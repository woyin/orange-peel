// Offline replay of observed failures. Never execute command strings from evidence files.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ProjectIndexer } from '../../src/indexer.ts';
import { findAffectedTests } from '../../src/affected-tests.ts';

export function scoreFailureFiles(files, candidates) {
  if (!files.length || new Set(files).size !== files.length) throw new Error('Invalid failure set');
  const selected = new Set(candidates.map(c => c.path));
  const missing = files.filter(f => !selected.has(f));
  return { candidates: selected.size, hits: files.length - missing.length, missing };
}

async function replay(parent, record) {
  const {repo, sha, source, before, line, failedFiles} = record;
  const dir = mkdtempSync(join(tmpdir(), 'op-native-'));
  try {
    const cwd = join(parent, repo.split('/')[1]);
    const archive = execFileSync('git', ['archive', '--format=tar', sha], { cwd, maxBuffer: 64 << 20 });
    execFileSync('tar', ['-xf', '-'], {cwd:dir, input:archive});
    const original = readFileSync(join(dir,source),'utf8');
    if (line ? !original.split('\n')[line-1]?.includes(before) : original.split(before).length !== 2) {
      throw new Error(`Mutation site mismatch for ${repo}`);
    }
    const indexer = new ProjectIndexer(dir);
    const {inputStatus, affectedTests, firstWave} = await findAffectedTests(indexer,[source],{explain:true, symbolWave:true});
    if (inputStatus !== 'indexed' || failedFiles.some(f => !indexer.getCache().files[f])) throw new Error(`Incomplete index for ${repo}`);
    const direct = affectedTests.filter(t => t.hop <= 1);
    return {repo, source, failedTests:record.failedTests.length, failedFiles:failedFiles.length,
      firstWave:scoreFailureFiles(failedFiles, firstWave.map(path => ({path}))),
      direct:scoreFailureFiles(failedFiles, direct), full:scoreFailureFiles(failedFiles, affectedTests),
      evidence: affectedTests.filter(t => failedFiles.includes(t.path))};
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) throw new Error('Usage: node native-recall.mjs <source-parent>');
  const records = ['core','web'].flatMap(group => JSON.parse(readFileSync(new URL(`./oss-native-${group}.json`,import.meta.url),'utf8')));
  if (process.argv.includes('--holdout')) {
    records.push(JSON.parse(readFileSync(new URL('./oss-java-holdout.json', import.meta.url), 'utf8')));
  }
  const results = [];
  for (const record of records) results.push(await replay(process.argv[2],record));
  console.log(JSON.stringify(results,null,2));
  if (results.some(r=>r.full.missing.length || r.firstWave.missing.length)) process.exitCode=1;
}
