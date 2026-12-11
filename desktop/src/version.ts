export function parseReleaseTag(tag: string): string | null {
  const match = /^desktop-v(\d+\.\d+\.\d+)$/.exec(tag);
  return match?.[1] ?? null;
}

export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}
