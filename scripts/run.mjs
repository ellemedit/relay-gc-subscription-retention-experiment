// Runs the experiments against BOTH the unpatched npm install and the patched
// vendor copy, writes results/*.json, and prints a compact summary.
// Usage: npm run experiment
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const unpatched = join(root, "node_modules", "relay-runtime");
const patched = join(root, "vendor", "relay-runtime-patched");

if (!existsSync(patched)) {
  console.error("vendor/relay-runtime-patched missing — run `npm run setup` first.");
  process.exit(1);
}

function run(script, relayPath, label) {
  const out = execFileSync(
    process.execPath,
    ["--expose-gc", join(root, script), relayPath, label],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(out);
}

const variants = [
  ["experiment-live-sub.cjs", "result-D"],
  ["experiment-release.cjs", "result-release"],
];

for (const [script, prefix] of variants) {
  for (const [path, label] of [[patched, "PATCHED"], [unpatched, "UNPATCHED"]]) {
    const res = run(script, path, label);
    const file = join(root, "results", `${prefix}-${label.toLowerCase()}.json`);
    writeFileSync(file, JSON.stringify(res, null, 2));
    console.log(`wrote ${file}`);
  }
}

// Compact summary of the load-bearing live-subscription experiment.
function load(p) {
  return JSON.parse(execFileSync("cat", [join(root, "results", p)], { encoding: "utf8" }));
}
for (const f of ["result-D-patched.json", "result-D-unpatched.json"]) {
  const d = load(f);
  const a = d.d1_buffer0;
  const b = d.d2_buffer0;
  console.log(`\n=== ${d.label} (live-subscription) ===`);
  console.log(
    `  D1 churn: survivedWhileLive=${a.survivedWhileLiveCount}/${a.cycles}  finalRecords=${a.finalRecords}`,
  );
  console.log(
    `  D2 accumulate: peakRecords=${b.peakRecords}  afterReleaseAllRecords=${b.afterReleaseAllRecords}`,
  );
}
