export const defaultPrefs: Prefs = { notifications: true, quietEnabled: false, quietStart: 22, quietEnd: 7, retentionDays: 7, launchAtLogin: false, weeklyReport: false };

const hour = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
};

export function sanitizePrefs(value: unknown): Prefs {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const days = Number(input["retentionDays"]);
  return {
    notifications: input["notifications"] !== false,
    quietEnabled: input["quietEnabled"] === true,
    quietStart: hour(input["quietStart"], defaultPrefs.quietStart),
    quietEnd: hour(input["quietEnd"], defaultPrefs.quietEnd),
    retentionDays: Number.isInteger(days) && days >= 1 && days <= 30 ? days : defaultPrefs.retentionDays,
    launchAtLogin: input["launchAtLogin"] === true,
    weeklyReport: input["weeklyReport"] === true
  };
}

export function inQuietHours(prefs: Prefs, now: Date): boolean {
  if (!prefs.quietEnabled || prefs.quietStart === prefs.quietEnd) return false;
  const h = now.getHours();
  return prefs.quietStart < prefs.quietEnd ? h >= prefs.quietStart && h < prefs.quietEnd : h >= prefs.quietStart || h < prefs.quietEnd;
}
