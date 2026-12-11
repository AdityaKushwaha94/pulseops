import { cp, mkdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
await rm(new URL("../desktop/dist", import.meta.url), { recursive: true, force: true });
for (const project of ["tsconfig.main.json", "tsconfig.renderer.json"]) {
  execFileSync(process.execPath, [tsc, "-p", `desktop/${project}`], { stdio: "inherit" });
}
await mkdir(new URL("../desktop/dist", import.meta.url), { recursive: true });
await cp(new URL("../desktop/static", import.meta.url), new URL("../desktop/dist", import.meta.url), { recursive: true });
console.log("Desktop build complete.");
