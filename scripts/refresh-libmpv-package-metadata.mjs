import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
for (const script of ["snapshot-libmpv-bridge-source.mjs", "generate-libmpv-dependency-provenance.mjs"]) {
  execFileSync(process.execPath, [resolve(root, "scripts", script)], { cwd: root, stdio: "inherit", windowsHide: true });
}
// Refresh only application-owned generated evidence, never third-party assets.
const path = resolve(root, "legal-components.json");
const legal = JSON.parse(await readFile(path, "utf8"));
for (const component of legal.components.filter(component => component.category === "application")) {
  for (const artifact of component.artifacts) {
    if (artifact.path === "libmpv-runtime.json" || artifact.path.startsWith("native/libmpv-runtime/")) {
      artifact.sha256 = createHash("sha256").update(await readFile(resolve(root, artifact.path))).digest("hex");
    }
  }
}
await writeFile(path, `${JSON.stringify(legal, null, 2)}\n`);
execFileSync(process.execPath, [resolve(root, "scripts/license-audit.mjs"), "--write"], { cwd: root, stdio: "inherit", windowsHide: true });
