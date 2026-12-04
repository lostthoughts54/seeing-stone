import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const lock = JSON.parse(await readFile(resolve(root, "native/libmpv-runtime/source-lock.json"), "utf8"));
const hash = (text) => createHash("sha256").update(text).digest("hex");
for (const relative of lock.patches) {
  const patch = JSON.parse(await readFile(resolve(root, relative), "utf8"));
  const path = resolve(root, ".runtime/libmpv-build/sources", patch.target);
  const source = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
  if (hash(source) === patch.patchedSha256) continue;
  if (hash(source) !== patch.originalSha256 || source.split(patch.remove).length !== 2) {
    throw new Error(`LIBMPV_PATCH_SOURCE_MISMATCH: ${patch.target}`);
  }
  const patched = source.replace(patch.remove, "");
  if (hash(patched) !== patch.patchedSha256) throw new Error(`LIBMPV_PATCH_HASH_MISMATCH: ${patch.target}`);
  await writeFile(path, patched);
  process.stdout.write(`Applied ${patch.name}\n`);
}
