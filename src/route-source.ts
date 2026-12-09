import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** True when every component from the canonical root to the folder is a real directory. */
async function directoryInside(base: string, folder: string, cache: Map<string, Promise<boolean>>): Promise<boolean> {
  if (folder === base) return true;
  if (!folder.startsWith(base + path.sep)) return false;
  const cached = cache.get(folder);
  if (cached) return cached;
  const pending = (async () => {
    if (!(await directoryInside(base, path.dirname(folder), cache))) return false;
    try {
      return (await lstat(folder)).isDirectory();
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  })();
  cache.set(folder, pending);
  return pending;
}

/** Reads an indexed regular file using a directory cache scoped to the current scan. */
export async function readRouteSource(base: string, absolute: string, directories: Map<string, Promise<boolean>>): Promise<string | undefined> {
  if (absolute !== base && !absolute.startsWith(base + path.sep)) return undefined;
  if (!(await directoryInside(base, path.dirname(absolute), directories))) return undefined;
  try {
    // lstat skips symlinks that have replaced indexed paths.
    if (!(await lstat(absolute)).isFile()) return undefined;
    return await readFile(absolute, "utf8");
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}
