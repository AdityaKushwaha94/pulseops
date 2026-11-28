import { randomBytes, randomUUID } from "node:crypto";
import { access, chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = resolve(repositoryRoot, "ops/load/user-credentials.json");
const partialPath = outputPath + ".partial";
const baseUrl = (process.env.PULSEOPS_BASE_URL ?? "").replace(/\/+$/, "");
const ownerEmail = process.env.PULSEOPS_OWNER_EMAIL ?? "";
const ownerPassword = process.env.PULSEOPS_OWNER_PASSWORD ?? "";
const count = Number(process.env.PULSEOPS_LOAD_USERS ?? 5000);

if (!baseUrl || !ownerEmail || !ownerPassword || !Number.isSafeInteger(count) || count < 1 || count > 50_000) {
  throw new Error("Set PULSEOPS_BASE_URL, PULSEOPS_OWNER_EMAIL, PULSEOPS_OWNER_PASSWORD, and PULSEOPS_LOAD_USERS (1–50000).");
}
const origin = new URL(baseUrl);
if (origin.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(origin.hostname)) {
  throw new Error("Load-user provisioning requires HTTPS outside localhost.");
}

async function requireUnused(path) {
  try {
    await access(path);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Refusing to overwrite existing load credentials: " + path);
}

await requireUnused(outputPath);
await requireUnused(partialPath);

const login = await fetch(new URL("/api/auth/login", origin), {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: origin.origin },
  body: JSON.stringify({ email: ownerEmail, password: ownerPassword })
});
if (!login.ok) throw new Error("PulseOps owner sign-in failed with HTTP " + login.status + ".");
const cookiePairs = login.headers.getSetCookie().map((value) => value.split(";", 1)[0]);
const csrfCookie = cookiePairs.find((value) => value.startsWith("pulseops_csrf="));
if (!csrfCookie || !cookiePairs.some((value) => value.startsWith("pulseops_session="))) {
  throw new Error("PulseOps did not return the expected browser session cookies.");
}
const csrfToken = csrfCookie.slice("pulseops_csrf=".length);
const cookieHeader = cookiePairs.join("; ");
const runId = randomUUID().slice(0, 8);
const users = [];

await mkdir(dirname(outputPath), { recursive: true });
async function savePartial() {
  await writeFile(partialPath, JSON.stringify(users, null, 2) + "\n", { mode: 0o600 });
  await chmod(partialPath, 0o600).catch(() => undefined);
}

for (let index = 0; index < count; index += 1) {
  const user = {
    email: `load-${runId}-${String(index + 1).padStart(5, "0")}@load-test.invalid`,
    password: randomBytes(24).toString("base64url"),
    role: "viewer"
  };
  while (true) {
    const response = await fetch(new URL("/api/users", origin), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin.origin,
        Cookie: cookieHeader,
        "X-CSRF-Token": csrfToken
      },
      body: JSON.stringify(user)
    });
    if (response.status === 201) break;
    if (response.status === 429) {
      console.log("Owner account reached its user-management rate limit; waiting one minute.");
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 60_000));
      continue;
    }
    const details = await response.json().catch(() => ({}));
    throw new Error(`Could not create load user ${index + 1}: HTTP ${response.status} ${details.detail ?? ""}`);
  }
  users.push({ email: user.email, password: user.password });
  if ((index + 1) % 100 === 0 || index + 1 === count) {
    await savePartial();
    console.log(`Created ${index + 1} of ${count} load accounts.`);
  }
}

await rename(partialPath, outputPath);
await chmod(outputPath, 0o600).catch(() => undefined);
console.log("Load credentials saved to " + outputPath + ". Keep this file private and delete it after the load run.");
