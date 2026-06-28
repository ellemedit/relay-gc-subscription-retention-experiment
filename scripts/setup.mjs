// Builds a PATCHED copy of relay-runtime alongside the UNPATCHED npm install,
// so the experiment can load both in one process and contrast them.
//
//   node_modules/relay-runtime         -> unpatched 21.0.1 (npm)
//   vendor/relay-runtime-patched       -> 21.0.1 + patches/relay-runtime@21.0.1.patch
//
// Run after `npm install`.  Usage: npm run setup
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const unpatched = join(root, "node_modules", "relay-runtime");
const patched = join(root, "vendor", "relay-runtime-patched");
const patchFile = join(root, "patches", "relay-runtime@21.0.1.patch");

if (!existsSync(unpatched)) {
  console.error("node_modules/relay-runtime not found — run `npm install` first.");
  process.exit(1);
}

// Sanity: the npm copy must be the pristine 21.0.1 (no markReferences).
const baseSubs = readFileSync(join(unpatched, "lib/store/RelayStoreSubscriptions.js"), "utf8");
if (baseSubs.includes("markReferences")) {
  console.error("node_modules/relay-runtime already contains the patch — expected pristine 21.0.1.");
  process.exit(1);
}

console.log("Copying node_modules/relay-runtime -> vendor/relay-runtime-patched ...");
rmSync(patched, { recursive: true, force: true });
cpSync(unpatched, patched, { recursive: true });

console.log("Applying patch ...");
execFileSync("patch", ["-p1", "--no-backup-if-mismatch", "-i", patchFile], {
  cwd: patched,
  stdio: "inherit",
});

// Verify the patch landed in the executed runtime (lib/*.js).
const patchedSubs = readFileSync(join(patched, "lib/store/RelayStoreSubscriptions.js"), "utf8");
const patchedStore = readFileSync(join(patched, "lib/store/RelayModernStore.js"), "utf8");
if (!patchedSubs.includes("markReferences") || !patchedStore.includes("_storeSubscriptions.markReferences")) {
  console.error("Patch did not apply to lib/*.js — aborting.");
  process.exit(1);
}
console.log("OK — patched runtime ready at vendor/relay-runtime-patched");
