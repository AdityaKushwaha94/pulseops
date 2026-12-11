import os from "node:os";

const OLLAMA = "http://127.0.0.1:11434";
const MODEL_TIMEOUT_MS = 120_000;

export interface InsightInput {
  host: LocalSnapshot["host"];
  thresholds: Thresholds;
  recent: SamplePoint[];
  alerts: AlertRecord[];
  processes: ProcessRow[];
  checks: HealthCheck[];
}

export interface Group { name: string; cpu: number; memKb: number; count: number }

export function groupProcesses(rows: ProcessRow[]): Group[] {
  const map = new Map<string, Group>();
  for (const row of rows) {
    const base = row.name.replace(/\s*\((?:Renderer|GPU|Plugin|Helper)[^)]*\)\s*$/i, "").replace(/ Helper.*$/i, "").trim() || row.name;
    const group = map.get(base) ?? { name: base, cpu: 0, memKb: 0, count: 0 };
    group.cpu += row.cpu;
    group.memKb += row.memKb;
    group.count += 1;
    map.set(base, group);
  }
  return [...map.values()];
}

const avg = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const gb = (kb: number): string => `${(kb / 1048576).toFixed(1)} GB`;

export function buildFacts(input: InsightInput): { facts: string; lines: string[]; topCpu: Group[]; topMem: Group[] } {
  const { host, thresholds, recent, alerts, processes, checks } = input;
  const groups = groupProcesses(processes);
  const topCpu = groups.filter((g) => g.cpu >= 3).sort((a, b) => b.cpu - a.cpu).slice(0, 5);
  const topMem = groups.sort((a, b) => b.memKb - a.memKb).slice(0, 5);
  const series = (key: "cpu" | "memory" | "disk"): number[] => recent.map((p) => p[key]);
  const lines: string[] = [];
  lines.push(`Computer: ${host.platform} ${host.arch}, ${host.cpus} cores, ${(host.memoryBytes / 2 ** 30).toFixed(0)} GB memory, up ${(os.uptime() / 86400).toFixed(1)} days`);
  if (recent.length) {
    const minutes = Math.max(1, Math.round((recent.at(-1)!.t - recent[0]!.t) / 60000));
    for (const [key, label] of [["cpu", "CPU"], ["memory", "Memory"], ["disk", "Disk"]] as const) {
      const s = series(key);
      lines.push(`${label} over the last ${minutes} min: average ${avg(s).toFixed(0)}%, peak ${Math.max(...s).toFixed(0)}%, now ${s.at(-1)!.toFixed(0)}% (alert limit ${thresholds[key]}%)`);
    }
    lines.push(`Load average now: ${recent.at(-1)!.load.toFixed(2)} on ${host.cpus} cores`);
  }
  const active = alerts.filter((a) => !a.resolvedAt);
  lines.push(active.length ? `Active alerts: ${active.map((a) => `${a.metric} above ${a.threshold}% (peak ${a.peak.toFixed(0)}%)`).join("; ")}` : "Active alerts: none");
  if (topCpu.length) lines.push(`Top apps by CPU: ${topCpu.map((g) => `${g.name} ${g.cpu.toFixed(0)}%${g.count > 1 ? ` (${g.count} processes)` : ""}`).join(", ")}`);
  lines.push(`Top apps by memory: ${topMem.map((g) => `${g.name} ${gb(g.memKb)}`).join(", ")}`);
  const warns = checks.filter((c) => c.status === "warn");
  lines.push(warns.length ? `Security and health warnings: ${warns.map((c) => `${c.label}: ${c.detail}`).join("; ")}` : "Security and health warnings: none");
  return { facts: lines.join("\n"), lines, topCpu, topMem };
}

export function summarizeByRules(input: InsightInput): string {
  const { thresholds, recent, alerts, checks } = input;
  const built = buildFacts(input);
  const last = recent.at(-1);
  if (!last) return "Still collecting data. Try again in a few seconds.";
  const out: string[] = [];
  const high = (["cpu", "memory", "disk"] as const).filter((k) => last[k] > thresholds[k]);
  const tight = (["cpu", "memory", "disk"] as const).filter((k) => last[k] > thresholds[k] * 0.85 && !high.includes(k));
  out.push(high.length ? `This computer is under pressure: ${high.map((k) => `${k} is at ${last[k].toFixed(0)}%`).join(" and ")}, above your limit.` : tight.length ? `This computer is running warm: ${tight.map((k) => `${k} is at ${last[k].toFixed(0)}%`).join(" and ")}, close to your limits.` : "This computer is healthy: CPU, memory and disk are all comfortably within your limits.");
  out.push(`CPU averaged ${avg(recent.map((p) => p.cpu)).toFixed(0)}% (peak ${Math.max(...recent.map((p) => p.cpu)).toFixed(0)}%), memory ${avg(recent.map((p) => p.memory)).toFixed(0)}%, disk ${last.disk.toFixed(0)}% used.`);
  const tips: string[] = [];
  const topMem = built.topMem[0];
  if (last.memory > thresholds.memory * 0.85 && topMem) tips.push(`Memory is the tightest resource. ${topMem.name} uses the most (${gb(topMem.memKb)}); quitting or restarting it would free the most space.`);
  const topCpu = built.topCpu[0];
  if (last.cpu > thresholds.cpu * 0.6 && topCpu) tips.push(`${topCpu.name} is using ${topCpu.cpu.toFixed(0)}% of CPU right now.`);
  if (last.disk > 85) tips.push("Disk space is getting low. Use the Storage tab to find large files and duplicates.");
  for (const c of checks.filter((x) => x.status === "warn")) tips.push(`${c.label}: ${c.detail}`);
  const active = alerts.filter((a) => !a.resolvedAt).length;
  if (active) tips.push(`${active} alert${active === 1 ? " is" : "s are"} active on the Overview page.`);
  return [...out, ...(tips.length ? ["", ...tips.slice(0, 4).map((t) => `• ${t}`)] : [])].join("\n");
}

interface Tag { name: string; size?: number; remote_host?: string; remote_model?: string }

export async function localModels(): Promise<string[]> {
  try {
    const response = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return [];
    const body = (await response.json()) as { models?: Tag[] };
    return (body.models ?? [])
      .filter((m) => (m.size ?? 0) > 0 && !m.remote_host && !m.remote_model && !/cloud/i.test(m.name) && !/embed/i.test(m.name))
      .sort((a, b) => (a.size ?? 0) - (b.size ?? 0))
      .map((m) => m.name);
  } catch { return []; }
}

const SYSTEM = "You are a concise assistant inside a computer monitoring app. Use only the data provided. Write exactly 3 short sentences describing the state of the computer, then up to 3 bullet points of practical advice starting with '- '. Do not invent numbers, do not mention that you are an AI, and use plain language.";

export async function chatWithModel(model: string, system: string, user: string): Promise<string> {
  const response = await fetch(`${OLLAMA}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    body: JSON.stringify({ model, stream: false, options: { temperature: 0.2, num_predict: 700 }, messages: [{ role: "system", content: system }, { role: "user", content: user }] })
  });
  if (!response.ok) throw new Error(`The local model answered ${response.status}.`);
  const body = (await response.json()) as { message?: { content?: string } };
  const text = (body.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "").trim();
  if (!text) throw new Error("The local model returned no text.");
  return text.replace(/^- /gm, "• ");
}

export function summarizeWithModel(model: string, facts: string): Promise<string> {
  return chatWithModel(model, SYSTEM, `Data:\n${facts}`);
}
