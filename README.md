# relay-runtime GC × active-subscription retention — runtime memory experiment

A self-contained, reproducible experiment for the **relay-runtime `21.0.1` garbage-collection patch** that retains records read by **active fragment subscriptions** (`snapshot.seenRecords`) as GC roots.

It answers one question empirically, against the **real** `RelayModernStore` / `RelayStoreSubscriptions` / `RelayReader` / `RelayReferenceMarker`:

> At runtime, does memory actually get **released** — i.e. does the patch fix the partial-read crash **without** leaking or holding records past when a fragment is unmounted?

Context: this was built to validate [cookieplace/crepe#7004](https://github.com/cookieplace/crepe/pull/7004) (PJM-1430). The patch itself lives in `patches/relay-runtime@21.0.1.patch`.

## The bug & the patch (one paragraph)

`RelayModernStore._collect()` computes GC reachability **only** from retained operations (`this._roots`). It ignores active store subscriptions — the reader snapshots that mounted fragments observe. When two operations reference the same parent record but select different subtrees, the op retaining the *parent* keeps it alive while the op that selected a *child* (e.g. a connection) is released and evicted from the release buffer. GC then collects that child **out from under a live fragment**, producing a *partial read*: the parent is present but the child the fragment dereferences is `undefined` → crash (e.g. `directMessageRoom.messages.__id`). The patch adds `RelayStoreSubscriptions.markReferences()`, which marks every record in each **live** subscription's `seenRecords` as a GC root — restoring *"observed ⇒ retained"*.

## Run it

Requirements: Node ≥ 18, `patch` (standard on macOS/Linux).

```bash
npm install        # installs the pristine (unpatched) relay-runtime@21.0.1
npm run setup      # builds vendor/relay-runtime-patched = 21.0.1 + the patch
npm run experiment # runs both experiments against BOTH builds, writes results/
```

`setup` leaves the **unpatched** runtime at `node_modules/relay-runtime` and a **patched** copy at `vendor/relay-runtime-patched`, so a single Node process loads both by explicit path and contrasts them.

## What it measures

Each experiment drives the real store through cycles that simulate **navigating to distinct DM rooms** — distinct record IDs per cycle (`User:u<i>`, a client-id'd connection, 300 `Message` edges+nodes) — so a genuine leak surfaces as **monotonic growth** in `store.getSource().size()`.

### `experiment-live-sub.cjs` — the load-bearing one

GC runs **while the subscription is LIVE**, so the patch's `markReferences()` actually fires.

- **D1 — churn (2000 cycles, `gcReleaseBufferSize=0`):** each cycle mounts a new room, releases the owning op's retain, then runs GC **with the subscription still live**, re-reads, then disposes the subscription + GC.
- **D2 — accumulate (200 concurrent live subscriptions):** mount 200 rooms keeping all subscriptions live, GC after each, then dispose all + GC.

| metric | PATCHED | UNPATCHED |
| --- | --- | --- |
| D1 data survives GC-while-live | **2000 / 2000** (`isMissingData=false`) | **0 / 2000** (connection collected = the crash) |
| D1 records after dispose (each cycle) | 0 | 0 |
| D1 finalRecords (after 2000 cycles) | **0** | 0 |
| D2 records at 200 live subs | **120,400** (linear, = working set) | 0 (collected immediately) |
| D2 records after disposing all | **0** | 0 |

**Reading:** the patch retains exactly the live fragment's working set under GC (`survivedWhileLive 2000/2000`), retention scales **linearly with live-subscription count** (D2 — bounded, not unbounded), and it is **fully released** once subscriptions are disposed (D1 per-cycle → 0; D2 → 0). The unpatched runtime reproduces the partial-read crash on every cycle.

### `experiment-release.cjs` — kept only for transparency

⚠️ Its loops dispose the subscription **before** GC, so `markReferences()` is a no-op there — patched == unpatched is a **tautology** and proves nothing about the patch. Included so the contrast (and the corrected methodology) is visible. The header says so too.

## Honest scope / what this does NOT prove

- **Store mechanics only.** Pure `relay-runtime` — no React / react-relay / Suspense / `<Activity>`. "Subscription is live" simply means the script didn't call `dispose()`. It does **not** model **when** React fires effect cleanup → `environment` dispose, which is the real teardown timing the production bug/fix hinge on.
- **`<Activity mode="hidden">` self-heal window is not reproduced.** D2's never-dispose loop is a manual stand-in, not Activity unmount/remount + offscreen cleanup deferral.
- **The trustworthy signal is record count (`store.getSource().size()`) and `isMissingData`** — not `heapUsed`. Reported MB deltas are within allocator/GC jitter (after a full release, resident V8 heap does **not** return to baseline; that is V8 page retention, not a Relay leak).
- D2's linear growth is **intended retention of live working sets**, not a leak and not a proof of memory-safety-under-load.
- `gcReleaseBufferSize=0` + synchronous `store.__gc()` only; the production default buffer (10) and the scheduler-driven GC path are not characterized here. Writes between subscribe and GC (stale `seenRecords` / pagination / optimistic updates) are out of scope.

## Files

```
patches/relay-runtime@21.0.1.patch   the patch under test (from crepe#7004)
experiment-live-sub.cjs              D1 + D2 (load-bearing)
experiment-release.cjs               release scenarios (no-op patch path — transparency only)
scripts/setup.mjs                    builds the patched vendor copy
scripts/run.mjs                      runs both builds, writes results/
results/                             checked-in output from one run (Node 24, macOS)
```

## License

MIT
