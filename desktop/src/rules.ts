const metrics = new Set(["cpu", "memory", "disk"]);
const actions = new Set(["notify", "quit-process"]);
const processNamePattern = /^[\w .+()-]{1,80}$/;
const COOLDOWN_MS = 10 * 60 * 1000;

export function sanitizeRule(value: unknown): Omit<AutomationRule, "id"> & { id?: number } {
  if (!value || typeof value !== "object") throw new Error("The rule is invalid.");
  const input = value as Record<string, unknown>;
  const name = typeof input["name"] === "string" ? input["name"].trim() : "";
  if (!name || name.length > 60) throw new Error("Give the rule a name of up to 60 characters.");
  if (typeof input["metric"] !== "string" || !metrics.has(input["metric"])) throw new Error("Choose CPU, memory, or disk.");
  const threshold = Number(input["threshold"]);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) throw new Error("The limit must be a whole number from 1 to 100.");
  const forSeconds = Number(input["forSeconds"]);
  if (!Number.isInteger(forSeconds) || forSeconds < 10 || forSeconds > 86_400) throw new Error("The duration must be between 10 seconds and 24 hours.");
  if (typeof input["action"] !== "string" || !actions.has(input["action"])) throw new Error("Choose an action.");
  const processName = typeof input["processName"] === "string" ? input["processName"].trim() : "";
  if (input["action"] === "quit-process" && !processNamePattern.test(processName)) throw new Error("Enter the exact name of the app to quit.");
  const rule: Omit<AutomationRule, "id"> & { id?: number } = {
    name,
    metric: input["metric"] as AutomationRule["metric"],
    threshold,
    forSeconds,
    action: input["action"] as AutomationRule["action"],
    processName: input["action"] === "quit-process" ? processName : "",
    enabled: input["enabled"] !== false
  };
  if (input["id"] !== undefined) {
    if (!Number.isInteger(input["id"])) throw new Error("The rule id is invalid.");
    rule.id = input["id"] as number;
  }
  return rule;
}

export function createRuleEngine(getRules: () => AutomationRule[], onFire: (rule: AutomationRule, point: SamplePoint) => void) {
  const breachStart = new Map<number, number>();
  const lastFired = new Map<number, number>();
  return {
    evaluate(point: SamplePoint): void {
      const live = new Set<number>();
      for (const rule of getRules()) {
        live.add(rule.id);
        if (!rule.enabled || point[rule.metric] <= rule.threshold) { breachStart.delete(rule.id); continue; }
        const start = breachStart.get(rule.id) ?? point.t;
        breachStart.set(rule.id, start);
        const cooled = point.t - (lastFired.get(rule.id) ?? 0) >= COOLDOWN_MS;
        if (point.t - start >= rule.forSeconds * 1000 && cooled) {
          lastFired.set(rule.id, point.t);
          onFire(rule, point);
        }
      }
      for (const id of [...breachStart.keys()]) if (!live.has(id)) breachStart.delete(id);
    }
  };
}
