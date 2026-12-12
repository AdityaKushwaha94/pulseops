import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const CHUNK = 4 * 1024 * 1024;
const TARGET_BYTES = 1024 * 1024 * 1024;
const MAX_MS = 12_000;

export async function diskSpeedTest(): Promise<OpMap["diskSpeed"]["result"]> {
  const dir = os.tmpdir();
  const stat = await fs.statfs(dir);
  if (stat.bavail * stat.bsize < 1024 ** 3) throw new Error("Not enough free space to run the test. At least 1 GB is needed.");
  const file = path.join(dir, `pulseops-disktest-${process.pid}-${Date.now()}.tmp`);
  const chunk = randomBytes(CHUNK);
  const handle = await fs.open(file, "w", 0o600);
  try {
    const start = process.hrtime.bigint();
    let written = 0;
    while (written < TARGET_BYTES && Number(process.hrtime.bigint() - start) / 1e6 < MAX_MS) {
      await handle.write(chunk, 0, CHUNK, written);
      written += CHUNK;
    }
    await handle.sync();
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const small = Buffer.alloc(4096, 1);
    const latencies: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = process.hrtime.bigint();
      await handle.write(small, 0, 4096, i * 4096);
      await handle.sync();
      latencies.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    latencies.sort((a, b) => a - b);
    return { writeMBps: Math.round(written / 1048576 / seconds), syncLatencyMs: Math.round(latencies[Math.floor(latencies.length / 2)]! * 100) / 100, testedMb: Math.round(written / 1048576), folder: dir };
  } finally {
    await handle.close().catch(() => undefined);
    await fs.rm(file, { force: true });
  }
}
