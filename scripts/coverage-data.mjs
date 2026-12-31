import { readFile, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function localPath(url) {
  if (!url.startsWith("file:")) return;
  const relative = path.relative(process.cwd(), fileURLToPath(url));
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return;
  const parts = relative.split(path.sep);
  if (!parts.includes("node_modules")) return parts.join("/");
}

export async function coveredFiles(dir) {
  const files = new Map();
  const entries = await readdir(dir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!/^coverage-\d+-\d+-\d+\.json$/.test(entry)) continue;
    const report = JSON.parse(await readFile(path.join(dir, entry), "utf8"));
    for (const script of report.result) {
      const file = localPath(script.url);
      if (!file) continue;
      for (const fn of script.functions) {
        if (!(fn.ranges[0]?.count > 0)) continue;
        if (!files.has(file)) files.set(file, new Set());
        if (fn.functionName) files.get(file).add(fn.functionName);
      }
    }
  }
  return files;
}

export const manifests = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'tsconfig.json'];

export function checkPath(file, root = process.cwd()) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new Error(`Expected an absolute coverage root: ${root}`);
  }
  if (typeof file !== 'string' || /[:\\\0]/.test(file) || file.split('/').some(p => !p || p === '..' || p === '.')) {
    throw new Error(`Expected a repository-relative path: ${file}`);
  }
  return file;
}

export async function digest(file, root = process.cwd()) {
  checkPath(file, root);
  try {
    const realRoot = await realpath(root);
    const expected = path.resolve(realRoot, file);
    const full = await realpath(expected);
    if (full !== expected) throw new Error(`Coverage path must not traverse symlinks: ${file}`);
    return createHash('sha256').update(await readFile(full)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
