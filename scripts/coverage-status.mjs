import { checkPath, digest, manifests } from './coverage-data.mjs';

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function fileMap(entries, hashes) {
  const map = Object.create(null);
  for (const [test, files] of Object.entries(entries)) {
    if (!record(files) || !Object.hasOwn(files, test)) throw new Error(`Invalid test coverage: ${test}`);
    map[test] = Object.keys(files);
    for (const [file, names] of Object.entries(files)) {
      if (!Object.hasOwn(hashes, file) || !hashes[file] || !Array.isArray(names) || !names.every(n => typeof n === 'string')) {
        throw new Error(`Invalid function coverage: ${file}`);
      }
    }
  }
  return map;
}

export async function loadSnapshot(snapshot, tests, inputs, indexed, root = process.cwd()) {
  const { hashes, entries, node } = snapshot;
  if (!record(hashes) || !record(entries) || !manifests.every(file => Object.hasOwn(hashes, file))) {
    throw new Error('Incomplete coverage snapshot');
  }
  const map = fileMap(entries, hashes);
  const stale = [];
  if (!Array.isArray(snapshot.sources) || snapshot.sources.some(file => typeof file !== 'string' || !Object.hasOwn(hashes, file))) {
    throw new Error('Incomplete source list in coverage snapshot');
  }
  if (JSON.stringify(Object.keys(indexed).sort()) !== JSON.stringify(snapshot.sources)) stale.push('source-list');
  if (node !== process.versions.node) stale.push('node-version');
  if (Object.keys(map).length !== tests.size || [...tests].some(test => !Object.hasOwn(map, test))) stale.push('test-list');
  for (const [file, hash] of Object.entries(hashes)) {
    checkPath(file, root);
    if (hash !== null && !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid coverage digest: ${file}`);
    // Baseline evidence is meant to rank changes in the requested production files.
    if (inputs.includes(file) && !tests.has(file) && !manifests.includes(file)) continue;
    if (await digest(file, root) !== hash) stale.push(file);
  }
  return { map, entries, stale };
}
