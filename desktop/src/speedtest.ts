import https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";

const HOST = "speed.cloudflare.com";
const MEASURE_MS = 9000;
const RAMP_MS = 1500;
const STREAMS = 4;
const UP_BYTES = 6_000_000;

const agent = (): https.Agent => new https.Agent({ keepAlive: true, maxSockets: 1 });

function request(options: https.RequestOptions, body?: Buffer): Promise<{ response: IncomingMessage; request: ClientRequest }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: HOST, headers: { "User-Agent": "PulseOps-Desktop", ...(options.headers ?? {}) }, ...options }, (response) => resolve({ response, request: req }));
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error("timeout")));
    req.end(body);
  });
}

async function latency(): Promise<number> {
  const a = agent();
  const times: number[] = [];
  try {
    for (let i = 0; i < 7; i += 1) {
      const start = performance.now();
      const { response } = await request({ path: `/__down?bytes=0&r=${Math.random()}`, agent: a, method: "GET" });
      await new Promise<void>((resolve) => { response.on("data", () => undefined); response.on("end", resolve); response.on("error", resolve); });
      if (i > 0) times.push(performance.now() - start);
    }
  } finally { a.destroy(); }
  times.sort((x, y) => x - y);
  return times[Math.floor(times.length / 2)] ?? 0;
}

interface Counter { bytes: number; atRamp: number | null }

function rampSnapshot(counter: Counter, start: number): void {
  if (counter.atRamp === null && performance.now() - start >= RAMP_MS) counter.atRamp = counter.bytes;
}

async function download(): Promise<{ mbps: number; bytes: number }> {
  const start = performance.now();
  const counter: Counter = { bytes: 0, atRamp: null };
  const stop = start + MEASURE_MS;
  await Promise.all(Array.from({ length: STREAMS }, async () => {
    const a = new https.Agent({ keepAlive: false });
    try {
      while (performance.now() < stop) {
        const { response, request: req } = await request({ path: `/__down?bytes=25000000&r=${Math.random()}`, agent: a, method: "GET" });
        if (response.statusCode !== 200) { response.resume(); return; }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { req.destroy(); resolve(); }, Math.max(0, stop - performance.now()));
          response.on("data", (chunk: Buffer) => { counter.bytes += chunk.length; rampSnapshot(counter, start); });
          response.on("end", () => { clearTimeout(timer); resolve(); });
          response.on("error", () => { clearTimeout(timer); resolve(); });
          response.on("close", () => { clearTimeout(timer); resolve(); });
        });
      }
    } catch { /* connection ended */ } finally { a.destroy(); }
  }));
  const elapsed = performance.now() - start;
  const measuredMs = counter.atRamp === null ? elapsed : elapsed - RAMP_MS;
  const measuredBytes = counter.atRamp === null ? counter.bytes : counter.bytes - counter.atRamp;
  return { mbps: measuredMs > 0 ? (measuredBytes * 8) / (measuredMs / 1000) / 1e6 : 0, bytes: counter.bytes };
}

async function upload(): Promise<{ mbps: number; bytes: number }> {
  const body = Buffer.alloc(UP_BYTES, 1);
  const start = performance.now();
  const stop = start + MEASURE_MS;
  const done: { t: number; bytes: number }[] = [];
  await Promise.all(Array.from({ length: STREAMS }, async () => {
    const a = new https.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      while (performance.now() < stop) {
        const { response } = await request({ path: "/__up", agent: a, method: "POST", headers: { "Content-Length": String(UP_BYTES), "Content-Type": "application/octet-stream" } }, body);
        await new Promise<void>((resolve) => { response.on("data", () => undefined); response.on("end", resolve); response.on("error", resolve); });
        done.push({ t: performance.now(), bytes: UP_BYTES });
      }
    } catch { /* connection ended */ } finally { a.destroy(); }
  }));
  const total = done.reduce((s, d) => s + d.bytes, 0);
  const last = Math.max(...done.map((d) => d.t), start + 1);
  return { mbps: total > 0 ? (total * 8) / ((last - start) / 1000) / 1e6 : 0, bytes: total };
}

export async function runSpeedTest(): Promise<OpMap["speedTest"]["result"]> {
  const latencyMs = await latency();
  const down = await download();
  const up = await upload();
  if (down.bytes === 0) throw new Error("No data came back. Check your connection.");
  return { downloadMbps: Math.round(down.mbps * 10) / 10, uploadMbps: Math.round(up.mbps * 10) / 10, latencyMs: Math.round(latencyMs), server: "Cloudflare", usedMb: Math.round((down.bytes + up.bytes) / 1e6) };
}
