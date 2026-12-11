import { groupProcesses } from "./insights";
import type { InsightInput } from "./insights";

export interface DiagnoseInput extends InsightInput { startupCount: number; uptimeDays: number; swapUsedGb: number }

const rank: Record<Finding["severity"], number> = { high: 0, medium: 1, low: 2 };
const gb = (kb: number): string => `${(kb / 1048576).toFixed(1)} GB`;
const avg = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

export function diagnose(input: DiagnoseInput): { headline: string; findings: Finding[] } {
  const { host, recent, processes, checks, startupCount, uptimeDays, swapUsedGb } = input;
  const out: Finding[] = [];
  const last = recent.at(-1);
  const groups = groupProcesses(processes);
  const byMem = groups.slice().sort((a, b) => b.memKb - a.memKb);
  const byCpu = groups.slice().sort((a, b) => b.cpu - a.cpu);
  const totalGb = host.memoryBytes / 2 ** 30;

  if (last) {
    if (last.memory > 85) {
      const top = byMem[0];
      out.push({ id: "memory", severity: last.memory > 92 ? "high" : "medium", title: "Memory is almost full",
        evidence: `${last.memory.toFixed(0)}% of memory is in use${top ? `, and ${top.name} alone uses ${gb(top.memKb)}` : ""}.`,
        advice: top ? `Close or restart ${top.name}, and any tabs or windows you are not using.` : "Close apps you are not using." });
    }
    if (last.mem && last.mem.compressed > totalGb * 0.2) {
      out.push({ id: "compressed", severity: "medium", title: "Your computer is squeezing memory to keep up",
        evidence: `${last.mem.compressed.toFixed(1)} GB is being compressed. That uses extra CPU and slows things down.`,
        advice: "Quitting one or two large apps will relieve this." });
    }
    if (swapUsedGb > 2) {
      out.push({ id: "swap", severity: swapUsedGb > 6 ? "high" : "medium", title: "Memory is spilling onto the disk",
        evidence: `${swapUsedGb.toFixed(1)} GB of swap is in use, which is much slower than real memory.`,
        advice: "Free up memory by closing large apps. Restarting also clears swap." });
    }
    const cpuAvg = avg(recent.slice(-150).map((p) => p.cpu));
    if (cpuAvg > 60) {
      const hogs = byCpu.filter((g) => g.cpu / host.cpus >= 5).slice(0, 3);
      out.push({ id: "cpu", severity: cpuAvg > 85 ? "high" : "medium", title: "The processor has been busy for a while",
        evidence: `CPU averaged ${cpuAvg.toFixed(0)}% over the last few minutes${hogs.length ? `. Busiest: ${hogs.map((g) => `${g.name} (${(g.cpu / host.cpus).toFixed(0)}%)`).join(", ")}` : ""}.`,
        advice: hogs[0] ? `Check what ${hogs[0].name} is doing, or close it.` : "Look at the Activity page to see what is running." });
    } else {
      const hog = byCpu[0];
      if (hog && hog.cpu / host.cpus > 25) out.push({ id: "cpu-one", severity: "medium", title: `${hog.name} is using a lot of CPU`, evidence: `It is using about ${(hog.cpu / host.cpus).toFixed(0)}% of the whole processor right now.`, advice: `Close ${hog.name} if you are not using it.` });
    }
    if (last.disk > 80) out.push({ id: "disk", severity: last.disk > 92 ? "high" : "medium", title: "The disk is nearly full", evidence: `${last.disk.toFixed(0)}% of the disk is used. Low free space slows everything down.`, advice: "Open the Storage page to find big and duplicate files." });
  }
  const heat = checks.find((c) => c.id === "thermal" && c.status === "warn");
  if (heat) out.push({ id: "heat", severity: "high", title: "The computer is running hot", evidence: heat.detail, advice: "Make sure the vents are clear, and close heavy apps. Heat makes the processor slow itself down." });
  if (uptimeDays > 14) out.push({ id: "uptime", severity: "low", title: "It has been a long time since a restart", evidence: `It has been on for ${uptimeDays.toFixed(0)} days.`, advice: "A restart clears memory and applies updates." });
  if (startupCount > 15) out.push({ id: "startup", severity: "low", title: "Many things start by themselves", evidence: `${startupCount} items open at sign-in.`, advice: "Remove ones you do not need on the Startup page." });
  const many = groups.filter((g) => g.count > 40).sort((a, b) => b.count - a.count)[0];
  if (many) out.push({ id: "many", severity: "low", title: `${many.name} has ${many.count} processes open`, evidence: `${many.name} runs ${many.count} processes, using ${gb(many.memKb)} together.`, advice: "Closing unused tabs or windows will free memory." });

  out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const headline = out.length === 0 ? "Nothing is clearly wrong. This computer looks healthy right now." : out[0]!.severity === "high" ? `Found ${out.length} thing${out.length === 1 ? "" : "s"} slowing this computer down. The biggest: ${out[0]!.title.toLowerCase()}.` : `Found ${out.length} small thing${out.length === 1 ? "" : "s"} worth a look. Nothing is severe.`;
  return { headline, findings: out };
}
