import { readFile, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const credentialsPath = resolve(repositoryRoot, "ops/load/user-credentials.json");
const baseUrl = (process.env.PULSEOPS_BASE_URL ?? "").replace(/\/+$/, "");
const ownerEmail = process.env.PULSEOPS_OWNER_EMAIL ?? "";
const ownerPassword = process.env.PULSEOPS_OWNER_PASSWORD ?? "";
if (!baseUrl || !ownerEmail || !ownerPassword) {
  throw new Error("Set PULSEOPS_BASE_URL, PULSEOPS_OWNER_EMAIL, and PULSEOPS_OWNER_PASSWORD.");
}
const origin = new URL(baseUrl);
if (origin.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(origin.hostname)) {
  throw new Error("Load-user cleanup requires HTTPS outside localhost.");
}
const credentials = JSON.parse(await readFile(credentialsPath, "utf8"));
if (!Array.isArray(credentials) || credentials.some((user) => typeof user.email !== "string")) {
  throw new Error("The load-user credentials file has an invalid format.");
}
const targetEmails = new Set(credentials.map((user) => user.email.toLowerCase()));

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

const users = [];
for (let offset = 0; ; offset += 100) {
  const response = await fetch(new URL(`/api/users?limit=100&offset=${offset}`, origin), { headers: { Cookie: cookieHeader } });
  if (!response.ok) throw new Error("Could not list workspace accounts: HTTP " + response.status + ".");
  const page = await response.json();
  users.push(...page.items.filter((user) => targetEmails.has(user.email.toLowerCase())));
  if (offset + page.limit >= page.total) break;
}

let removed = 0;
for (const user of users) {
  while (true) {
    const response = await fetch(new URL("/api/users/" + encodeURIComponent(user.id), origin), {
      method: "DELETE",
      headers: {
        Origin: origin.origin,
        Cookie: cookieHeader,
        "X-CSRF-Token": csrfToken
      }
    });
    if (response.status === 204 || response.status === 404) break;
    if (response.status === 429) {
      console.log("Owner account reached its user-management rate limit; waiting one minute.");
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 60_000));
      continue;
    }
    const details = await response.json().catch(() => ({}));
    throw new Error(`Could not remove load user ${user.email}: HTTP ${response.status} ${details.detail ?? ""}`);
  }
  removed += 1;
  if (removed % 100 === 0 || removed === users.length) console.log(`Removed ${removed} of ${users.length} load accounts.`);
}

await unlink(credentialsPath);
console.log("Removed matching load accounts and deleted the local credentials file.");
