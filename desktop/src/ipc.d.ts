interface DirEntry { name: string; dir: boolean; link: boolean; size: number; mtime: number }
interface DirListing { path: string; parent: string | null; entries: DirEntry[]; truncated: boolean }
interface SearchResult { results: { path: string; dir: boolean }[]; partial: boolean }
interface SizeRow { name: string; dir: boolean; bytes: number; partial: boolean }
interface CleanupTarget { label: string; path: string; bytes: number; partial: boolean; missing?: boolean }
interface ProcessRow { pid: number; ppid?: number; name: string; user: string; cpu: number; memKb: number }
interface NetInterface { name: string; family: string; address: string; mac: string; internal: boolean }
interface Connection { pid: number; process: string; local: string; remote: string }
interface StartupItem { id: string; name: string; scope: string; kind: string; removable: boolean; path?: string; detail?: string }
interface HostInfo { platform: string; sep: string; dirs: { home: string; desktop: string; documents: string; downloads: string } }
interface Thresholds { cpu: number; memory: number; disk: number }
interface MemoryParts { app: number; wired: number; compressed: number; cached: number; free: number }
interface SamplePoint { t: number; cpu: number; memory: number; disk: number; load: number; netIn?: number; netOut?: number; netInBytes?: number; netOutBytes?: number; cores?: number[]; mem?: MemoryParts }
interface AlertRecord { id: number; metric: "cpu" | "memory" | "disk"; threshold: number; peak: number; openedAt: number; resolvedAt: number | null }
interface LocalSnapshot {
  host: { name: string; platform: string; arch: string; cpus: number; memoryBytes: number; uptime: number };
  thresholds: Thresholds;
  history: SamplePoint[];
  alerts: AlertRecord[];
}
interface Cancellable { cancelled?: true }

interface OpMap {
  hostInfo: { args: Record<string, never>; result: HostInfo };
  listDir: { args: { path: string }; result: DirListing };
  search: { args: { root: string; query: string }; result: SearchResult };
  sizes: { args: { path: string }; result: { path: string; rows: SizeRow[] } };
  targets: { args: Record<string, never>; result: CleanupTarget[] };
  processes: { args: Record<string, never>; result: ProcessRow[] };
  interfaces: { args: Record<string, never>; result: NetInterface[] };
  connections: { args: { state: "LISTEN" | "ESTABLISHED" }; result: Connection[] };
  ping: { args: { host: string }; result: { output: string } };
  lookup: { args: { host: string }; result: { addresses: string[] } };
  startupItems: { args: Record<string, never>; result: StartupItem[] };
  makeFolder: { args: { folder: string; name: string }; result: { path: string } };
  renameItem: { args: { source: string; name: string }; result: { path: string } };
  copyItem: { args: { source: string; folder: string; name?: string }; result: { path: string } };
  moveItem: { args: { source: string; folder: string; name?: string }; result: { path: string } };
  trash: { args: { paths: string[] }; result: Cancellable & { moved?: number; failed?: number } };
  killProcess: { args: { pid: number; name?: string; force?: boolean }; result: Cancellable & { pid?: number } };
  openItem: { args: { path: string }; result: Cancellable & { opened?: true } };
  revealItem: { args: { path: string }; result: { revealed: true } };
  chooseFolder: { args: Record<string, never>; result: { path: string | null } };
  removeStartup: { args: { id: string }; result: Cancellable & { removed?: true } };
}

interface PulseOpsDesktop {
  getConnection(): Promise<{ url: string; message: string }>;
  connect(url: string): Promise<{ connected: true }>;
  startLocal(): Promise<{ connected: true }>;
  getLocalState(): Promise<LocalSnapshot>;
  setThresholds(value: Thresholds): Promise<Thresholds>;
  op<K extends keyof OpMap>(name: K, args: OpMap[K]["args"]): Promise<OpMap[K]["result"]>;
  showConnect(): Promise<void>;
  onSample(callback: (payload: { point: SamplePoint; alerts: AlertRecord[] }) => void): void;
}

interface AutomationRule { id: number; name: string; metric: "cpu" | "memory" | "disk"; threshold: number; forSeconds: number; action: "notify" | "quit-process"; processName: string; enabled: boolean }
interface AuditEntry { id: number; t: number; action: string; detail: string }
interface OpMap {
  history: { args: { rangeMs: number }; result: { bucketMs: number; points: SamplePoint[] } };
  listRules: { args: Record<string, never>; result: AutomationRule[] };
  saveRule: { args: { rule: Omit<AutomationRule, "id"> & { id?: number } }; result: Cancellable & { rule?: AutomationRule } };
  deleteRule: { args: { id: number }; result: { deleted: true } };
  auditLog: { args: Record<string, never>; result: AuditEntry[] };
}

interface AppInfo { name: string; path: string; bundleId: string; version: string }
interface Leftover { path: string; label: string; bytes: number }
interface NetUsageRow { name: string; pid: number; inBytes: number; outBytes: number }
interface ServiceRow { name: string; state: string; detail: string }
interface OpMap {
  apps: { args: Record<string, never>; result: { supported: boolean; note: string; apps: AppInfo[] } };
  appDetails: { args: { path: string }; result: { bytes: number; partial: boolean; leftovers: Leftover[] } };
  uninstallApp: { args: { path: string; leftovers: string[] }; result: Cancellable & { trashed?: number; failed?: number } };
  openAppSettings: { args: Record<string, never>; result: { opened: true } };
  netUsage: { args: Record<string, never>; result: { supported: boolean; note: string; rows: NetUsageRow[] } };
  services: { args: Record<string, never>; result: { kind: string; supported: boolean; rows: ServiceRow[] } };
}

interface FoundFile { path: string; bytes: number; mtime: number }
interface OpMap {
  largeFiles: { args: { root: string; minBytes?: number }; result: { files: FoundFile[]; partial: boolean; scanned: number } };
  duplicates: { args: { root: string; minBytes: number }; result: { groups: { bytes: number; files: { path: string; mtime: number }[] }[]; reclaimable: number; partial: boolean; scanned: number } };
}

interface HealthCheck { id: string; label: string; status: "ok" | "warn" | "unknown"; detail: string; canOpenSettings: boolean }
interface OpMap {
  health: { args: Record<string, never>; result: { platform: string; checks: HealthCheck[] } };
  checkUpdates: { args: Record<string, never>; result: { supported: boolean; updates: string[]; note: string } };
  openSecuritySettings: { args: { id: string }; result: { opened: true } };
}

interface OpMap {
  insights: { args: { model?: string | null }; result: { source: "rules" | "model"; model: string; text: string; facts: string; models: string[]; note: string } };
}

interface Finding { id: string; severity: "high" | "medium" | "low"; title: string; evidence: string; advice: string }
interface Suspect { name: string; growthMb: number; perHourMb: number; minutes: number; nowGb: number }
interface OpMap {
  diagnose: { args: Record<string, never>; result: { headline: string; findings: Finding[] } };
  baseline: { args: Record<string, never>; result: { ready: boolean; cpu: number; memory: number; disk: number; samples: number } };
  watchlist: { args: Record<string, never>; result: Suspect[] };
}

interface UsageDay { day: string; rx: number; tx: number }
interface AppUsageRow { name: string; rx: number; tx: number }
interface OpMap {
  dataUsage: { args: Record<string, never>; result: { days: UsageDay[]; since: string } };
  appUsage: { args: { days: number }; result: { supported: boolean; note: string; rows: AppUsageRow[] } };
  speedTest: { args: Record<string, never>; result: Cancellable & { downloadMbps?: number; uploadMbps?: number; latencyMs?: number; server?: string; usedMb?: number } };
}

interface OpMap {
  ask: { args: { question: string; model?: string | null; hours?: number }; result: { answer: string; source: "model" | "history"; model: string; note: string } };
  exportReport: { args: { hours: number; model?: string | null }; result: Cancellable & { path?: string } };
}

interface Prefs { notifications: boolean; quietEnabled: boolean; quietStart: number; quietEnd: number; retentionDays: number; launchAtLogin: boolean; weeklyReport: boolean }
interface OpMap {
  getPrefs: { args: Record<string, never>; result: Prefs };
  setPrefs: { args: { prefs: Prefs }; result: Prefs };
  exportSettings: { args: Record<string, never>; result: Cancellable & { path?: string } };
  importSettings: { args: Record<string, never>; result: Cancellable & { rules?: number } };
}

interface BatteryInfo { present: boolean; percent: number; state: string; minutesRemaining: number | null; cycles: number | null; healthPct: number | null; tempC: number | null }
interface BatteryPoint { t: number; pct: number; charging: boolean }
interface OpMap {
  battery: { args: { hours?: number }; result: { info: BatteryInfo; points: BatteryPoint[]; apps: { name: string; avg: number }[]; appsSupported: boolean; days: number } };
}

interface OpenPort { process: string; pid: number; port: number; address: string; exposed: boolean }
interface BackgroundItem { label: string; path: string; program: string; scope: string; level: "warn" | "info"; issue: string }
interface OpMap {
  securityReview: { args: Record<string, never>; result: { ports: OpenPort[]; portsNote: string; background: BackgroundItem[]; scanned: number; backgroundSupported: boolean } };
}

interface MiniData { cpu: number; memory: number; disk: number; netIn: number; netOut: number; battery: { percent: number; state: string } | null; apps: { byCpu: { name: string; cpu: number }[]; byMemory: { name: string; memKb: number }[] } }
interface PulseOpsMini { onData(callback: (data: MiniData) => void): void; open(): void; quit(): void }

interface OpMap {
  diskSpeed: { args: Record<string, never>; result: Cancellable & { writeMBps?: number; syncLatencyMs?: number; testedMb?: number; folder?: string } };
  diskForecast: { args: Record<string, never>; result: { ready: boolean; current: number; slopePerDay: number; daysLeft: number | null; spanDays: number; confidence: "low" | "medium" | "high"; note: string } };
}
