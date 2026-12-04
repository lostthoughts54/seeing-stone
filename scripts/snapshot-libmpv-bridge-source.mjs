import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const staging = resolve(root, ".runtime", "bridge-source-staging");
if (!staging.startsWith(resolve(root, ".runtime") + sep)) throw new Error("Bridge source staging escapes the runtime directory.");
const metadata = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const files = ["LICENSE", "package.json", "native/libmpv-bridge/binding.gyp", "native/libmpv-bridge/README.md",
  "scripts/build-libmpv-native-bridge.ps1", "scripts/check-libmpv-native-toolchain.ps1"];
for (const entry of await readdir(resolve(root, "native/libmpv-bridge/src"), { withFileTypes: true })) {
  if (entry.isFile()) files.push(`native/libmpv-bridge/src/${entry.name}`);
}
const sourceHash = createHash("sha256");
for (const file of files.sort()) sourceHash.update(file).update("\0").update(await readFile(resolve(root, file))).update("\0");
const revision = sourceHash.digest("hex");
const filename = `Seeing-Stone-${metadata.version}-bridge-source-${revision.slice(0, 12)}.zip`;
const archive = resolve(root, "artifacts", filename);
await rm(staging, { recursive: true, force: true });
const fixedTime = new Date("2000-01-01T00:00:00Z");
for (const file of files) {
  const destination = resolve(staging, file);
  await mkdir(dirname(destination), { recursive: true });
  await cp(resolve(root, file), destination);
  await utimes(destination, fixedTime, fixedTime);
}
await mkdir(dirname(archive), { recursive: true });
execFileSync("tar", ["-a", "-cf", archive, "-C", staging, ...files], { windowsHide: true });
const hash = createHash("sha256").update(await readFile(archive)).digest("hex");
const manifestPath = resolve(root, "redistribution-compliance.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const application = manifest.components.find(component => component.id === "seeing-stone");
if (!application) throw new Error("Application source component is missing.");
Object.assign(application, { owner: `Seeing Stone application ${metadata.version}`, version: metadata.version,
  source: `application-source/ inside Seeing-Stone-${metadata.version}-corresponding-source.zip` });
const bridge = manifest.components.find(component => component.id === "seeing-stone-bridge");
if (!bridge) throw new Error("Native bridge source component is missing.");
Object.assign(bridge, { owner: `Seeing Stone ${metadata.version}`, version: metadata.version,
  name: "Seeing Stone native libmpv bridge", revision: `sha256:${revision}`, sourceArchive: filename });
manifest.sourceArchives = manifest.sourceArchives.filter(source => !source.filename.startsWith(`Seeing-Stone-${metadata.version}-bridge-source-`));
manifest.sourceArchives.unshift({ filename, url: `urn:sha256:${hash}`, localPath: `artifacts/${filename}`,
  sha256: hash, inclusion: "required-corresponding-source" });
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`Native bridge source snapshot: ${filename}\n`);
