export interface SeriesPoint { t: number; kb: number }

export function analyzeSeries(points: SeriesPoint[]): { growthMb: number; perHourMb: number; r2: number; minutes: number } | null {
  if (points.length < 20) return null;
  const t0 = points[0]!.t;
  const xs = points.map((p) => (p.t - t0) / 60000);
  const ys = points.map((p) => p.kb / 1024);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i += 1) { sxy += (xs[i]! - mx) * (ys[i]! - my); sxx += (xs[i]! - mx) ** 2; syy += (ys[i]! - my) ** 2; }
  if (sxx === 0 || syy === 0) return null;
  const slope = sxy / sxx;
  const r2 = (sxy * sxy) / (sxx * syy);
  const minutes = xs[n - 1]!;
  return { growthMb: slope * minutes, perHourMb: slope * 60, r2, minutes };
}

export function isLeakSuspect(points: SeriesPoint[]): Suspect | null {
  const a = analyzeSeries(points);
  if (!a) return null;
  const first = points[0]!.kb / 1024;
  const last = points.at(-1)!.kb / 1024;
  if (a.growthMb >= 500 && a.perHourMb >= 300 && a.r2 >= 0.8 && last > first * 1.25) return { name: "", growthMb: a.growthMb, perHourMb: a.perHourMb, minutes: a.minutes, nowGb: last / 1024 };
  return null;
}

export function createLeakWatcher(onSuspect: (suspect: Suspect) => void) {
  const history = new Map<string, SeriesPoint[]>();
  const notified = new Map<string, number>();
  let suspects: Suspect[] = [];
  return {
    record(t: number, groups: { name: string; memKb: number }[]): void {
      for (const g of groups) {
        const list = history.get(g.name) ?? [];
        list.push({ t, kb: g.memKb });
        if (list.length > 180) list.shift();
        history.set(g.name, list);
      }
      for (const key of [...history.keys()]) if (!groups.some((g) => g.name === key)) history.delete(key);
      suspects = [];
      for (const [name, points] of history) {
        const s = isLeakSuspect(points);
        if (!s) continue;
        suspects.push({ ...s, name });
        if (t - (notified.get(name) ?? 0) > 6 * 3600 * 1000) { notified.set(name, t); onSuspect({ ...s, name }); }
      }
      suspects.sort((a, b) => b.perHourMb - a.perHourMb);
    },
    suspects(): Suspect[] { return suspects.slice(); }
  };
}
