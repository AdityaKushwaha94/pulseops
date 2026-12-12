export interface DiskForecast { ready: boolean; current: number; slopePerDay: number; daysLeft: number | null; spanDays: number; confidence: "low" | "medium" | "high"; note: string }

export function forecastDisk(points: { t: number; disk: number }[]): DiskForecast {
  const n = points.length;
  const current = points.at(-1)?.disk ?? 0;
  const spanDays = n > 1 ? (points[n - 1]!.t - points[0]!.t) / 86_400_000 : 0;
  const base: DiskForecast = { ready: false, current: Math.round(current * 10) / 10, slopePerDay: 0, daysLeft: null, spanDays: Math.round(spanDays * 10) / 10, confidence: "low", note: "" };
  if (n < 12 || spanDays < 1) return { ...base, note: "PulseOps needs at least a day of history to estimate this. Check back tomorrow." };
  const t0 = points[0]!.t;
  const xs = points.map((p) => (p.t - t0) / 86_400_000);
  const ys = points.map((p) => p.disk);
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i]! - mx) * (ys[i]! - my); sxx += (xs[i]! - mx) ** 2; syy += (ys[i]! - my) ** 2; }
  const slope = sxx ? sxy / sxx : 0;
  const r2 = sxx && syy ? (sxy * sxy) / (sxx * syy) : 0;
  const confidence = spanDays >= 5 && r2 >= 0.6 ? "high" : spanDays >= 2 && r2 >= 0.3 ? "medium" : "low";
  const result: DiskForecast = { ...base, ready: true, slopePerDay: Math.round(slope * 100) / 100, confidence, note: "" };
  if (slope < 0.05) return { ...result, note: slope < -0.05 ? "Disk usage has been going down." : "Disk usage is stable. It is not on track to fill up." };
  const daysLeft = Math.round((100 - current) / slope);
  return { ...result, daysLeft, note: `Usage is growing about ${slope.toFixed(2)} percentage points per day.` };
}
