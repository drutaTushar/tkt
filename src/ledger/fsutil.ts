import { randomBytes } from "crypto";
import {
  closeSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync,
} from "fs";
import { basename, dirname, join } from "path";

/**
 * Durable atomic write: temp file + fsync + rename (or link when `exclusive`,
 * which fails with EEXIST instead of replacing) + fsync of the directory.
 * Readers see either nothing or the complete file. Temp names start with "."
 * and end in ".tmp", so scanners ignore them.
 */
export function atomicWrite(path: string, content: string, exclusive = false): void {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o666);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (exclusive) { linkSync(tmp, path); unlinkSync(tmp); }
    else renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  fsyncDir(dir);
}

/** mkdir -p that also makes the new directory entries durable. */
export function ensureDir(path: string): void {
  try {
    mkdirSync(path);
  } catch (e: any) {
    if (e.code === "EEXIST") return;
    if (e.code !== "ENOENT") throw e;
    ensureDir(dirname(path));
    try { mkdirSync(path); } catch (e2: any) { if (e2.code !== "EEXIST") throw e2; }
  }
  fsyncDir(dirname(path));
}

export function fsyncDir(dir: string): void {
  try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch {}
}
