import { spawn } from 'node:child_process';
import { link, lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkPath, coveredFiles, digest, manifests } from './coverage-data.mjs';

function execute(command, args, test, dir) {
  return new Promise((resolve, reject) => {
    const noProxy = new Set((process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',').map(item => item.trim()).filter(Boolean));
    for (const host of ['localhost', '127.0.0.1', '::1']) noProxy.add(host);
    const proxyList = [...noProxy].join(',');
    const child = spawn(command, [...args, path.resolve(test)], {
      env: { ...process.env, NO_PROXY: proxyList, no_proxy: proxyList, NODE_V8_COVERAGE: dir }, stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Test failed: ${test} (${code})`)));
  });
}

async function sourceList(root) {
  const dist = new URL('../dist/src/indexer.js', import.meta.url);
  const { ProjectIndexer } = await import((await lstat(dist).catch(() => null)) ? dist.href : '../src/indexer.ts');
  const indexer = new ProjectIndexer(process.cwd(), { cachePath: path.join(root, 'index.json') });
  await indexer.refresh(false);
  return Object.keys(indexer.getCache().files).sort();
}

async function previousMap(file) {
  const stat = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular snapshot file');
  const text = await readFile(file, 'utf8');
  const data = JSON.parse(text);
  if (data?.format !== 'orange-peel-v1' || !data.entries || !data.hashes) throw new Error('Refusing to replace an unrelated file');
  return text;
}

async function collect(tests, command, args, root) {
  const sources = await sourceList(root);
  const entries = Object.create(null);
  const hashes = Object.create(null);
  for (const file of new Set([...manifests, ...tests, ...sources])) hashes[file] = await digest(file);
  for (const [i, test] of tests.entries()) {
    if (!hashes[test]) throw new Error(`Missing test: ${test}`);
    const dir = path.join(root, String(i));
    await execute(command, args, test, dir);
    const covered = await coveredFiles(dir);
    if (!covered.has(test)) throw new Error(`No V8 coverage for ${test}`);
    entries[test] = Object.create(null);
    for (const [file, names] of covered) {
      if (!Object.hasOwn(hashes, file)) hashes[file] = await digest(file);
      if (!hashes[file]) throw new Error(`Missing covered file: ${file}`);
      entries[test][file] = [...names].sort();
    }
  }
  if (JSON.stringify(await sourceList(root)) !== JSON.stringify(sources)) throw new Error('Source list changed during collection');
  for (const [file, hash] of Object.entries(hashes)) {
    if (await digest(file) !== hash) throw new Error(`Changed during coverage collection: ${file}`);
  }
  return { format: 'orange-peel-v1', node: process.versions.node, sources, hashes, entries };
}

async function main([list, output, separator, command, ...args]) {
  if (!output || separator !== '--' || !command) throw new Error('Usage: node refresh-coverage.mjs tests.json map.json -- <runner> [args...]');
  const raw = JSON.parse(await readFile(list, 'utf8'));
  if (!Array.isArray(raw) || !raw.length || raw.some(file => typeof file !== "string")) throw new Error('Expected a non-empty test list');
  const tests = [...new Set(raw.map(file => checkPath(file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, ''))))];
  if ([list, ...tests, ...manifests].some(file => path.resolve(file) === path.resolve(output))) throw new Error('Output conflicts with input');
  const previous = await previousMap(output);
  const root = await mkdtemp(path.join(tmpdir(), 'orange-v8-'));
  try {
    const map = await collect(tests, command, args, root);
    const staging = await mkdtemp(path.join(path.dirname(output), '.orange-map-'));
    try {
      const temp = path.join(staging, 'map.json');
      await writeFile(temp, JSON.stringify(map) + '\n');
      if (previous === null) await link(temp, output);
      else {
        if (await previousMap(output) !== previous) throw new Error('Output changed during collection');
        await rename(temp, output);
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
