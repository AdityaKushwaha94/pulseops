import { DatabaseSync } from "node:sqlite";

const SAMPLE_INTERVAL_MS = 10_000;
const MAX_RETENTION_MS = 30 * 24 * 3600 * 1000;
const AUDIT_LIMIT = 200;

export interface Bucket { t: number; cpu: number; cpuMax: number; memory: number; memoryMax: number; disk: number; netIn: number; netOut: number }

export function openStore(file: string) {
  let retentionMs = 7 * 24 * 3600 * 1000;
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS samples (t INTEGER PRIMARY KEY, cpu REAL NOT NULL, memory REAL NOT NULL, disk REAL NOT NULL, load REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS net_daily (day TEXT PRIMARY KEY, rx INTEGER NOT NULL DEFAULT 0, tx INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS net_app_daily (day TEXT NOT NULL, app TEXT NOT NULL, rx INTEGER NOT NULL DEFAULT 0, tx INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, app));
    CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS battery (t INTEGER PRIMARY KEY, pct REAL NOT NULL, charging INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS battery_app_daily (day TEXT NOT NULL, app TEXT NOT NULL, total REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, app));
    CREATE TABLE IF NOT EXISTS battery_samples (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
  `);
  const columns = (db.prepare("PRAGMA table_info(samples)").all() as unknown as { name: string }[]).map((c) => c.name);
  if (!columns.includes("net_in")) db.exec("ALTER TABLE samples ADD COLUMN net_in REAL NOT NULL DEFAULT 0; ALTER TABLE samples ADD COLUMN net_out REAL NOT NULL DEFAULT 0;");
  const insertSample = db.prepare("INSERT OR REPLACE INTO samples (t, cpu, memory, disk, load, net_in, net_out) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertAudit = db.prepare("INSERT INTO audit (t, action, detail) VALUES (?, ?, ?)");
  let lastStored = 0;

  return {
    addSample(point: SamplePoint): void {
      if (point.t - lastStored < SAMPLE_INTERVAL_MS) return;
      lastStored = point.t;
      insertSample.run(point.t, point.cpu, point.memory, point.disk, point.load, point.netIn ?? 0, point.netOut ?? 0);
    },
    history(rangeMs: number): { bucketMs: number; points: SamplePoint[] } {
      const range = Math.min(Math.max(rangeMs, 60_000), retentionMs);
      const bucketMs = Math.max(SAMPLE_INTERVAL_MS, Math.ceil(range / 240 / SAMPLE_INTERVAL_MS) * SAMPLE_INTERVAL_MS);
      const rows = db.prepare(
        "SELECT CAST(t / ?1 AS INTEGER) * ?1 AS t, AVG(cpu) AS cpu, AVG(memory) AS memory, AVG(disk) AS disk, AVG(load) AS load, AVG(net_in) AS netIn, AVG(net_out) AS netOut FROM samples WHERE t >= ?2 GROUP BY 1 ORDER BY 1"
      ).all(bucketMs, Date.now() - range) as unknown as SamplePoint[];
      return { bucketMs, points: rows.map((r) => ({ t: Number(r.t), cpu: Math.round(r.cpu * 10) / 10, memory: Math.round(r.memory * 10) / 10, disk: Math.round(r.disk * 10) / 10, load: Math.round(r.load * 100) / 100, netIn: Math.round(Number(r.netIn ?? 0)), netOut: Math.round(Number(r.netOut ?? 0)) })) };
    },
    buckets(rangeMs: number, bucketMs: number): Bucket[] {
      const range = Math.min(Math.max(rangeMs, 60_000), retentionMs);
      const offset = -new Date().getTimezoneOffset() * 60_000;
      const rows = db.prepare(
        "SELECT CAST((t + ?1) / ?2 AS INTEGER) * ?2 - ?1 AS t, AVG(cpu) AS cpu, MAX(cpu) AS cpuMax, AVG(memory) AS memory, MAX(memory) AS memoryMax, AVG(disk) AS disk, AVG(net_in) AS netIn, AVG(net_out) AS netOut FROM samples WHERE t >= ?3 GROUP BY 1 ORDER BY 1"
      ).all(offset, bucketMs, Date.now() - range) as unknown as Bucket[];
      return rows.map((r) => ({ t: Number(r.t), cpu: Number(r.cpu), cpuMax: Number(r.cpuMax), memory: Number(r.memory), memoryMax: Number(r.memoryMax), disk: Number(r.disk), netIn: Number(r.netIn ?? 0), netOut: Number(r.netOut ?? 0) }));
    },
    audit(action: string, detail: string): void {
      insertAudit.run(Date.now(), action.slice(0, 60), detail.slice(0, 500));
      db.prepare("DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT ?)").run(AUDIT_LIMIT * 5);
    },
    auditLog(): AuditEntry[] {
      return db.prepare("SELECT id, t, action, detail FROM audit ORDER BY id DESC LIMIT ?").all(AUDIT_LIMIT) as unknown as AuditEntry[];
    },
    rules(): AutomationRule[] {
      const rows = db.prepare("SELECT id, json FROM rules ORDER BY id").all() as unknown as { id: number; json: string }[];
      return rows.map((row) => ({ ...(JSON.parse(row.json) as Omit<AutomationRule, "id">), id: Number(row.id) }));
    },
    saveRule(rule: Omit<AutomationRule, "id"> & { id?: number }): AutomationRule {
      const { id, ...rest } = rule;
      if (id !== undefined) {
        const result = db.prepare("UPDATE rules SET json = ? WHERE id = ?").run(JSON.stringify(rest), id);
        if (Number(result.changes) === 0) throw new Error("That rule no longer exists.");
        return { ...rest, id };
      }
      const result = db.prepare("INSERT INTO rules (json) VALUES (?)").run(JSON.stringify(rest));
      return { ...rest, id: Number(result.lastInsertRowid) };
    },
    deleteRule(id: number): void {
      db.prepare("DELETE FROM rules WHERE id = ?").run(id);
    },
    baseline(): { ready: boolean; cpu: number; memory: number; disk: number; samples: number } {
      const row = db.prepare(
        "SELECT COUNT(*) AS n, AVG(cpu) AS cpu, AVG(memory) AS memory, AVG(disk) AS disk FROM samples WHERE t < ? AND CAST(strftime('%H', t / 1000, 'unixepoch', 'localtime') AS INTEGER) = CAST(strftime('%H', 'now', 'localtime') AS INTEGER)"
      ).get(Date.now() - 3600_000) as unknown as { n: number; cpu: number | null; memory: number | null; disk: number | null };
      const n = Number(row.n);
      return { ready: n >= 60 && row.cpu !== null, cpu: Math.round(Number(row.cpu ?? 0)), memory: Math.round(Number(row.memory ?? 0)), disk: Math.round(Number(row.disk ?? 0)), samples: n };
    },
    addUsage(day: string, rx: number, tx: number): void {
      db.prepare("INSERT INTO net_daily (day, rx, tx) VALUES (?1, ?2, ?3) ON CONFLICT(day) DO UPDATE SET rx = rx + ?2, tx = tx + ?3").run(day, Math.round(rx), Math.round(tx));
    },
    usageDays(limit: number): { days: UsageDay[]; since: string } {
      const days = db.prepare("SELECT day, rx, tx FROM net_daily ORDER BY day DESC LIMIT ?").all(limit) as unknown as UsageDay[];
      const first = db.prepare("SELECT MIN(day) AS d FROM net_daily").get() as unknown as { d: string | null };
      return { days: days.map((d) => ({ day: d.day, rx: Number(d.rx), tx: Number(d.tx) })).reverse(), since: first.d ?? "" };
    },
    addAppUsage(day: string, rows: AppUsageRow[]): void {
      const stmt = db.prepare("INSERT INTO net_app_daily (day, app, rx, tx) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(day, app) DO UPDATE SET rx = rx + ?3, tx = tx + ?4");
      for (const r of rows) if (r.rx > 0 || r.tx > 0) stmt.run(day, r.name.slice(0, 120), Math.round(r.rx), Math.round(r.tx));
    },
    appUsage(sinceDay: string): AppUsageRow[] {
      const rows = db.prepare("SELECT app AS name, SUM(rx) AS rx, SUM(tx) AS tx FROM net_app_daily WHERE day >= ? GROUP BY app ORDER BY SUM(rx) + SUM(tx) DESC LIMIT 40").all(sinceDay) as unknown as AppUsageRow[];
      return rows.map((r) => ({ name: r.name, rx: Number(r.rx), tx: Number(r.tx) }));
    },
    setRetentionDays(days: number): void { retentionMs = Math.min(Math.max(days, 1) * 24 * 3600 * 1000, MAX_RETENTION_MS); },
    addBattery(t: number, pct: number, charging: boolean): void {
      db.prepare("INSERT OR REPLACE INTO battery (t, pct, charging) VALUES (?, ?, ?)").run(t, pct, charging ? 1 : 0);
    },
    batteryHistory(rangeMs: number): BatteryPoint[] {
      const range = Math.min(Math.max(rangeMs, 60_000), retentionMs);
      const bucket = Math.max(60_000, Math.ceil(range / 240 / 60_000) * 60_000);
      const rows = db.prepare("SELECT CAST(t / ?1 AS INTEGER) * ?1 AS t, AVG(pct) AS pct, MAX(charging) AS charging FROM battery WHERE t >= ?2 GROUP BY 1 ORDER BY 1").all(bucket, Date.now() - range) as unknown as { t: number; pct: number; charging: number }[];
      return rows.map((r) => ({ t: Number(r.t), pct: Math.round(Number(r.pct) * 10) / 10, charging: Number(r.charging) === 1 }));
    },
    addBatteryApps(day: string, rows: { name: string; score: number }[]): void {
      db.prepare("INSERT INTO battery_samples (day, n) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1").run(day);
      const stmt = db.prepare("INSERT INTO battery_app_daily (day, app, total) VALUES (?1, ?2, ?3) ON CONFLICT(day, app) DO UPDATE SET total = total + ?3");
      for (const r of rows.slice(0, 25)) stmt.run(day, r.name.slice(0, 120), r.score);
    },
    batteryApps(sinceDay: string): { name: string; avg: number }[] {
      const n = Number((db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM battery_samples WHERE day >= ?").get(sinceDay) as unknown as { n: number }).n);
      if (!n) return [];
      const rows = db.prepare("SELECT app AS name, SUM(total) AS total FROM battery_app_daily WHERE day >= ? GROUP BY app ORDER BY SUM(total) DESC LIMIT 10").all(sinceDay) as unknown as { name: string; total: number }[];
      return rows.map((r) => ({ name: r.name, avg: Math.round((Number(r.total) / n) * 10) / 10 }));
    },
    prune(): void {
      db.prepare("DELETE FROM battery WHERE t < ?").run(Date.now() - retentionMs);
      const batteryCutoff = new Date(Date.now() - retentionMs).toLocaleDateString("en-CA");
      db.prepare("DELETE FROM battery_app_daily WHERE day < ?").run(batteryCutoff);
      db.prepare("DELETE FROM battery_samples WHERE day < ?").run(batteryCutoff);
      db.prepare("DELETE FROM samples WHERE t < ?").run(Date.now() - retentionMs);
      const cutoff = new Date(Date.now() - 400 * 86400000).toLocaleDateString("en-CA");
      db.prepare("DELETE FROM net_daily WHERE day < ?").run(cutoff);
      db.prepare("DELETE FROM net_app_daily WHERE day < ?").run(cutoff);
    },
    close(): void { db.close(); }
  };
}

export type Store = ReturnType<typeof openStore>;
