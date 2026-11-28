import { cp, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const source = resolve("src/pulseops/web");
const target = resolve("dist/web");
await mkdir(target, { recursive: true });
await cp(source, target, { recursive: true, force: true });
