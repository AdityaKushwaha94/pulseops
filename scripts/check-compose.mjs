import { readFile } from "node:fs/promises";
import { parseDocument } from "yaml";

const source = await readFile("docker-compose.yml", "utf8");
const document = parseDocument(source, { uniqueKeys: true });
if (document.errors.length > 0) {
  throw new AggregateError(document.errors, "docker-compose.yml could not be parsed");
}

const compose = document.toJS();
for (const service of ["postgres", "redis", "migrate", "api", "maintenance", "demo"]) {
  if (!compose.services?.[service]) throw new Error("Missing Compose service: " + service);
}
const postgresMounts = compose.services.postgres.volumes ?? [];
if (!postgresMounts.some((mount) => typeof mount === "string"
  ? mount.endsWith(":/var/lib/postgresql")
  : typeof mount === "object" && mount.target === "/var/lib/postgresql")) {
  throw new Error("PostgreSQL 18 data must be stored under /var/lib/postgresql.");
}
const workflowSource = await readFile(".github/workflows/ci.yml", "utf8");
const workflowDocument = parseDocument(workflowSource, { uniqueKeys: true });
if (workflowDocument.errors.length > 0) {
  throw new AggregateError(workflowDocument.errors, "CI workflow could not be parsed");
}
const workflow = workflowDocument.toJS();
if (!workflow.jobs?.validate?.steps?.some((step) => step.run === "npm run migrate")) {
  throw new Error("CI workflow must apply the PostgreSQL migrations.");
}
console.log("Compose and CI YAML are valid; PostgreSQL persistence and migration checks are present.");
