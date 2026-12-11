import { DatabaseSync } from "node:sqlite";

const SAMPLE_INTERVAL_MS = 10_000;
const RETENTION_MS = 7 * 24 * 3600 * 1000;
const AUDIT_LIMIT = 200;

export function openStore(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS samples (t INTEGER PRIMARY KEY, cpu REAL NOT NULL, memory REAL NOT NULL, disk REAL NOT NULL, load REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL);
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
      const range = Math.min(Math.max(rangeMs, 60_000), RETENTION_MS);
      const bucketMs = Math.max(SAMPLE_INTERVAL_MS, Math.ceil(range / 240 / SAMPLE_INTERVAL_MS) * SAMPLE_INTERVAL_MS);
      const rows = db.prepare(
        "SELECT (t / ?1) * ?1 AS t, AVG(cpu) AS cpu, AVG(memory) AS memory, AVG(disk) AS disk, AVG(load) AS load, AVG(net_in) AS netIn, AVG(net_out) AS netOut FROM samples WHERE t >= ?2 GROUP BY 1 ORDER BY 1"
      ).all(bucketMs, Date.now() - range) as unknown as SamplePoint[];
      return { bucketMs, points: rows.map((r) => ({ t: Number(r.t), cpu: Math.round(r.cpu * 10) / 10, memory: Math.round(r.memory * 10) / 10, disk: Math.round(r.disk * 10) / 10, load: Math.round(r.load * 100) / 100, netIn: Math.round(Number(r.netIn ?? 0)), netOut: Math.round(Number(r.netOut ?? 0)) })) };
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
    prune(): void {
      db.prepare("DELETE FROM samples WHERE t < ?").run(Date.now() - RETENTION_MS);
    },
    close(): void { db.close(); }
  };
}

export type Store = ReturnType<typeof openStore>;
