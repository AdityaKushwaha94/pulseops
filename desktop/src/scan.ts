import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { absPath, isProtected } from "./ops";

const MAX_FILES = 150_000;
const SCAN_BUDGET_MS = 25_000;
const skipDirs = new Set([".git", "node_modules", ".Trash", ".npm", ".cache"]);
const skipSuffixes = [".app", ".photoslibrary", ".musiclibrary", ".tvlibrary", ".fcpbundle", ".xcodeproj"];

interface ScanResult { files: FoundFile[]; partial: boolean }

async function scanFiles(root: string, minBytes: number): Promise<ScanResult> {
  const start = absPath(root);
  if (isProtected(start) && start !== os.homedir()) throw new Error("Choose a folder in your own files, not a system folder.");
  const deadline = Date.now() + SCAN_BUDGET_MS;
  const files: FoundFile[] = [];
  const stack = [start];
  let partial = false;
  while (stack.length) {
    if (Date.now() > deadline || files.length >= MAX_FILES) { partial = true; break; }
    const dir = stack.pop()!;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    const stats = await Promise.all(entries.map(async (entry) => {
      if (entry.isSymbolicLink()) return null;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const topLevelLibrary = process.platform === "darwin" && dir === os.homedir() && entry.name === "Library";
        if (!skipDirs.has(entry.name) && !topLevelLibrary && !skipSuffixes.some((s) => entry.name.endsWith(s))) stack.push(full);
        return null;
      }
      if (!entry.isFile()) return null;
      try {
        const stat = await fs.stat(full);
        return stat.size >= minBytes ? { path: full, bytes: stat.size, mtime: stat.mtimeMs } : null;
      } catch { return null; }
    }));
    for (const stat of stats) if (stat) files.push(stat);
  }
  return { files, partial };
}

export async function largeFiles({ root, minBytes }: OpMap["largeFiles"]["args"]): Promise<OpMap["largeFiles"]["result"]> {
  const floor = Math.max(1024 * 1024, Math.min(Number(minBytes) || 10 * 1024 * 1024, 10 * 1024 ** 3));
  const { files, partial } = await scanFiles(root, floor);
  return { files: files.sort((a, b) => b.bytes - a.bytes).slice(0, 60), partial, scanned: files.length };
}

async function headHash(file: string, bytes: number): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(65536, bytes));
    await handle.read(buffer, 0, buffer.length, 0);
    return createHash("sha1").update(buffer).digest("hex");
  } finally { await handle.close(); }
}

function fullHash(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}

function groupBy<T>(items: T[], key: (item: T) => string): T[][] {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item); else map.set(k, [item]);
  }
  return [...map.values()].filter((list) => list.length > 1);
}

export async function duplicates({ root, minBytes }: OpMap["duplicates"]["args"]): Promise<OpMap["duplicates"]["result"]> {
  const floor = Math.max(1024, Math.min(Number(minBytes) || 1024 * 1024, 10 * 1024 ** 3));
  const { files, partial: scanPartial } = await scanFiles(root, floor);
  const deadline = Date.now() + SCAN_BUDGET_MS;
  let partial = scanPartial;
  const groups: OpMap["duplicates"]["result"]["groups"] = [];
  for (const sameSize of groupBy(files, (f) => String(f.bytes))) {
    if (Date.now() > deadline) { partial = true; break; }
    const heads: [FoundFile, string][] = [];
    for (const file of sameSize) { try { heads.push([file, await headHash(file.path, file.bytes)]); } catch { /* unreadable */ } }
    for (const sameHead of groupBy(heads, ([, hash]) => hash)) {
      const hashed: [FoundFile, string][] = [];
      for (const [file] of sameHead) { try { hashed.push([file, await fullHash(file.path)]); } catch { /* unreadable */ } }
      for (const identical of groupBy(hashed, ([, hash]) => hash)) {
        groups.push({ bytes: identical[0]![0].bytes, files: identical.map(([f]) => ({ path: f.path, mtime: f.mtime })).sort((a, b) => a.mtime - b.mtime) });
      }
    }
  }
  groups.sort((a, b) => b.bytes * (b.files.length - 1) - a.bytes * (a.files.length - 1));
  return { groups: groups.slice(0, 200), reclaimable: groups.reduce((sum, g) => sum + g.bytes * (g.files.length - 1), 0), partial, scanned: files.length };
}
