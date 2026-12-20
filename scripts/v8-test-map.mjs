// Run from the baseline project root. Each test must have a separate, fresh V8 directory.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { coveredFiles } from './coverage-data.mjs';

const [list, root] = process.argv.slice(2);
if (!root) throw new Error("Usage: node v8-test-map.mjs <tests.json> <coverage-directory>");
const tests = JSON.parse(await readFile(list, "utf8"));
if (!Array.isArray(tests) || !tests.length) throw new Error("Expected a non-empty JSON test list");
const map = Object.create(null);
for (const input of tests) {
  if (typeof input !== "string") throw new Error("Invalid test name");
  const file = input.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (file.includes(":") || file.split("/").some(part => !part || part === ".." || part === ".")) throw new Error(`Invalid test path: ${file}`);
  const files = await coveredFiles(path.join(root, file));
  // A process that never loaded the requested test cannot establish its coverage.
  if (files.has(file)) map[file] = [...files.keys()].sort();
}
console.log(JSON.stringify(map, null, 2));
