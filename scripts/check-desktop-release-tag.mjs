import { readFile } from "node:fs/promises";

const desktopPackage = JSON.parse(await readFile(new URL("../desktop/package.json", import.meta.url), "utf8"));
const expectedTag = `desktop-v${desktopPackage.version}`;
const actualTag = process.env.GITHUB_REF_NAME;

if (!actualTag) {
  console.error("GITHUB_REF_NAME is required to validate a desktop release tag.");
  process.exit(1);
}

if (actualTag !== expectedTag) {
  console.error(`Tag ${actualTag} does not match the desktop package version; expected ${expectedTag}.`);
  process.exit(1);
}

console.log(`Desktop release tag ${actualTag} matches package version ${desktopPackage.version}.`);
