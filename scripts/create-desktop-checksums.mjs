import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";

const directory = resolve(process.argv[2] ?? "release/desktop");
const checksumFile = resolve(directory, "SHA256SUMS.txt");
const installerPattern = /\.(?:appimage|deb|dmg|exe|msi|zip)$/i;

async function collectInstallers(currentDirectory) {
  const found = [];
  for (const entry of await readdir(currentDirectory, { withFileTypes: true })) {
    const entryPath = resolve(currentDirectory, entry.name);
    if (entry.isDirectory()) found.push(...await collectInstallers(entryPath));
    else if (entry.isFile() && installerPattern.test(entry.name)) found.push(entryPath);
  }
  return found;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const installers = (await collectInstallers(directory)).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
if (installers.length === 0) throw new Error(`No desktop installer artifacts found under ${directory}.`);

const lines = [];
for (const installer of installers) {
  const relativePath = relative(directory, installer).replaceAll("\\", "/");
  lines.push(`${await sha256(installer)}  ${relativePath}`);
}

await writeFile(checksumFile, `${lines.join("\n")}\n`, "utf8");
console.log(`Wrote ${installers.length} SHA-256 checksums to ${basename(checksumFile)}.`);
