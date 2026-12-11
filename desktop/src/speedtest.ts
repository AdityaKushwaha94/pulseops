import { net } from "electron";

const HOST = "https://speed.cloudflare.com";
const MEASURE_MS = 8000;
const PARALLEL = 4;
const CHUNK_UP = 1_000_000;

async function latency(): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const response = await net.fetch(`${HOST}/__down?bytes=0&r=${Math.random()}`, { signal: AbortSignal.timeout(8000) });
    await response.arrayBuffer();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)] ?? 0;
}

async function download(): Promise<{ mbps: number; bytes: number }> {
  const controller = new AbortController();
  const start = performance.now();
  const timer = setTimeout(() => controller.abort(), MEASURE_MS);
  let total = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (!controller.signal.aborted) {
      try {
        const response = await net.fetch(`${HOST}/__down?bytes=25000000&r=${Math.random()}`, { signal: controller.signal });
        if (!response.ok) return;
        const reader = response.body?.getReader();
        if (!reader) return;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
        }
      } catch { return; }
    }
  }));
  clearTimeout(timer);
  const seconds = (performance.now() - start) / 1000;
  return { mbps: (total * 8) / seconds / 1e6, bytes: total };
}

async function upload(): Promise<{ mbps: number; bytes: number }> {
  const body = new Uint8Array(CHUNK_UP);
  const start = performance.now();
  let total = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (performance.now() - start < MEASURE_MS) {
      try {
        const response = await net.fetch(`${HOST}/__up`, { method: "POST", body, signal: AbortSignal.timeout(MEASURE_MS + 6000) });
        await response.arrayBuffer();
        total += CHUNK_UP;
      } catch { return; }
    }
  }));
  const seconds = (performance.now() - start) / 1000;
  return { mbps: (total * 8) / seconds / 1e6, bytes: total };
}

export async function runSpeedTest(): Promise<OpMap["speedTest"]["result"]> {
  const latencyMs = await latency();
  const down = await download();
  const up = await upload();
  if (down.bytes === 0) throw new Error("No data came back. Check your connection.");
  return { downloadMbps: Math.round(down.mbps * 10) / 10, uploadMbps: Math.round(up.mbps * 10) / 10, latencyMs: Math.round(latencyMs), server: "Cloudflare", usedMb: Math.round((down.bytes + up.bytes) / 1e6) };
}
