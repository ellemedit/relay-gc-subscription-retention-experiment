/**
 * PJM-1430 runtime memory experiment — RELEASE scenarios.
 *
 * ⚠️ CAVEAT (read this): the scenarioRelease loops below call sub.dispose()
 * BEFORE runGcSync(), so at GC time the store has NO live subscription and the
 * patch's markReferences() is a no-op. Patched == unpatched here is therefore a
 * TAUTOLOGY and proves nothing about the patch. This file is kept only for
 * transparency / contrast. The load-bearing experiment that actually exercises
 * the patch under load is `experiment-live-sub.cjs` (GC runs while the
 * subscription is LIVE). See README.
 *
 * Drives the REAL RelayModernStore through thousands of "navigate to a DM room
 * and back" cycles and measures whether memory is actually released at runtime,
 * against BOTH the patched and unpatched relay-runtime@21.0.1.
 *
 * Each cycle uses DISTINCT record IDs (User:u<i>, connection client-id under it,
 * Message:<i>-m<j>) — i.e. a genuinely new room each time — so a real leak would
 * surface as monotonic growth in store record count / heapUsed.
 *
 * Usage: node --expose-gc relay-gc-mem-experiment.cjs <abs-path-to-relay-runtime> <label>
 */

const RELAY_PATH = process.argv[2];
const LABEL = process.argv[3] || RELAY_PATH;
if (!RELAY_PATH) {
  console.error("usage: node --expose-gc experiment.cjs <relay-runtime-path> <label>");
  process.exit(2);
}

const relay = require(RELAY_PATH);
const {
  Environment,
  Network,
  Observable,
  RecordSource,
  Store,
  createOperationDescriptor,
  createReaderSelector,
} = relay;

const MESSAGES_PER_ROOM = 300; // connection size per "room"
const scalar = (name) => ({ alias: null, args: null, kind: "ScalarField", name, storageKey: null });

// --- per-cycle artifact generator (distinct ids) ----------------------------
function makeArtifacts(i) {
  const userId = `u${i}`;
  const nodeArg = [{ kind: "Literal", name: "id", value: userId }];
  const storageKey = `node(id:"${userId}")`;

  const messagesConnectionNormalization = {
    alias: null, args: null, concreteType: "MessageConnection", kind: "LinkedField",
    name: "messages", plural: false, storageKey: null,
    selections: [
      scalar("__typename"),
      {
        alias: null, args: null, concreteType: "MessageEdge", kind: "LinkedField",
        name: "edges", plural: true, storageKey: null,
        selections: [
          scalar("__typename"),
          {
            alias: null, args: null, concreteType: "Message", kind: "LinkedField",
            name: "node", plural: false, storageKey: null,
            selections: [scalar("__typename"), scalar("id"), scalar("body")],
          },
        ],
      },
    ],
  };

  const nodeField = (selections) => ({
    alias: null, args: nodeArg, concreteType: "User", kind: "LinkedField",
    name: "node", plural: false, storageKey, selections,
  });

  // ParentQuery: retains User:u<i> but selects ONLY the scalar fields (no connection).
  const ParentQuery = {
    fragment: { argumentDefinitions: [], kind: "Fragment", metadata: null, name: `ParentQuery${i}`,
      selections: [nodeField([scalar("__typename"), scalar("id")])], type: "Query", abstractKey: null },
    kind: "Request",
    operation: { argumentDefinitions: [], kind: "Operation", name: `ParentQuery${i}`,
      selections: [nodeField([scalar("__typename"), scalar("id")])] },
    params: { cacheID: `parent-${i}`, id: null, metadata: {}, name: `ParentQuery${i}`,
      operationKind: "query", text: `query ParentQuery${i} { node(id:"${userId}") { __typename id } }` },
  };

  // FullQuery: selects the messages connection (the released-on-navigation op).
  const FullQuery = {
    fragment: { argumentDefinitions: [], kind: "Fragment", metadata: null, name: `FullQuery${i}`,
      selections: [nodeField([scalar("__typename"), scalar("id"), scalar("name")])], type: "Query", abstractKey: null },
    kind: "Request",
    operation: { argumentDefinitions: [], kind: "Operation", name: `FullQuery${i}`,
      selections: [nodeField([scalar("__typename"), scalar("id"), scalar("name"), messagesConnectionNormalization])] },
    params: { cacheID: `full-${i}`, id: null, metadata: {}, name: `FullQuery${i}`,
      operationKind: "query", text: `query FullQuery${i} { node(id:"${userId}") { messages { edges { node { id body } } } } }` },
  };

  // Reader fragment that observes the connection subtree (mounted DirectMessageList).
  const UserMessagesFragment = {
    argumentDefinitions: [], kind: "Fragment", metadata: null, name: `UserMessages${i}`,
    type: "User", abstractKey: null,
    selections: [
      scalar("id"),
      {
        alias: null, args: null, concreteType: "MessageConnection", kind: "LinkedField",
        name: "messages", plural: false, storageKey: null,
        selections: [{
          alias: null, args: null, concreteType: "MessageEdge", kind: "LinkedField",
          name: "edges", plural: true, storageKey: null,
          selections: [{
            alias: null, args: null, concreteType: "Message", kind: "LinkedField",
            name: "node", plural: false, storageKey: null,
            selections: [scalar("id"), scalar("body")],
          }],
        }],
      },
    ],
  };

  const edges = [];
  for (let j = 0; j < MESSAGES_PER_ROOM; j++) {
    edges.push({ __typename: "MessageEdge", node: { __typename: "Message", id: `${i}-m${j}`, body: `msg ${i}-${j} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` } });
  }
  const PAYLOAD = { node: { __typename: "User", id: userId, name: `User ${i}`, messages: { __typename: "MessageConnection", edges } } };

  return { ParentQuery, FullQuery, UserMessagesFragment, PAYLOAD, userId };
}

function runGcSync(store) {
  store.__gc();
}

function heapMB() {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed / 1048576;
}

// --- Scenario A: release-after-unmount across N distinct rooms --------------
// Each cycle: commit a room, retain its full op, mount (subscribe) the connection
// fragment, then UNMOUNT (dispose subscription) + RELEASE (dispose retain) + GC.
// Expect store record count to return to baseline every cycle (memory released).
function scenarioRelease(CYCLES, gcReleaseBufferSize) {
  const store = new Store(new RecordSource(), { gcReleaseBufferSize });
  const environment = new Environment({
    network: Network.create(() => Observable.create(() => { throw new Error("no network"); })),
    store,
  });

  const samples = [];
  const baseline = store.getSource().size();
  let mountedPeak = 0;

  for (let i = 0; i < CYCLES; i++) {
    const { FullQuery, UserMessagesFragment, PAYLOAD } = makeArtifacts(i);
    const fullOp = createOperationDescriptor(FullQuery, {});
    environment.commitPayload(fullOp, PAYLOAD);
    const fullRetain = environment.retain(fullOp);

    const selector = createReaderSelector(UserMessagesFragment, makeArtifacts(i).userId, {}, fullOp.request);
    const snapshot = environment.lookup(selector);
    if (i === 0 && snapshot.isMissingData) throw new Error("setup error: missing data on mount");
    const sub = environment.subscribe(snapshot, () => {});
    mountedPeak = Math.max(mountedPeak, store.getSource().size());

    // unmount + release
    sub.dispose();
    fullRetain.dispose();
    runGcSync(store);

    if (i % Math.max(1, Math.floor(CYCLES / 20)) === 0 || i === CYCLES - 1) {
      samples.push({ cycle: i, records: store.getSource().size(), heapMB: +heapMB().toFixed(2) });
    }
  }

  return {
    scenario: `release-after-unmount (buffer=${gcReleaseBufferSize})`,
    baseline, mountedPeak,
    finalRecords: store.getSource().size(),
    samples,
  };
}

// --- Scenario B: retention-while-subscribed vs collect-after-dispose --------
// Reproduces the bug topology: parent op retains User only (no connection),
// connection fragment mounted, full op released, GC.
//  - patched:   connection subtree SURVIVES (retained because observed)
//  - unpatched: connection subtree COLLECTED (partial read = the crash)
// Then dispose subscription + GC: BOTH must collect (release on unmount).
function scenarioRetention() {
  const store = new Store(new RecordSource(), { gcReleaseBufferSize: 0 });
  const environment = new Environment({
    network: Network.create(() => Observable.create(() => { throw new Error("no network"); })),
    store,
  });
  const { ParentQuery, FullQuery, UserMessagesFragment, PAYLOAD, userId } = makeArtifacts(0);
  const fullOp = createOperationDescriptor(FullQuery, {});
  const parentOp = createOperationDescriptor(ParentQuery, {});
  environment.commitPayload(fullOp, PAYLOAD);
  environment.retain(parentOp); // keep User:u0 alive, but parent doesn't select messages

  const selector = createReaderSelector(UserMessagesFragment, userId, {}, fullOp.request);
  const snapshot = environment.lookup(selector);
  const seen = snapshot.seenRecords.size;
  const sub = environment.subscribe(snapshot, () => {});

  environment.retain(fullOp).dispose(); // release the page query
  runGcSync(store);

  const afterReleaseWhileSubscribed = environment.lookup(selector);
  const survivedWhileSubscribed = !afterReleaseWhileSubscribed.isMissingData;
  const recordsWhileSubscribed = store.getSource().size();

  sub.dispose(); // unmount
  runGcSync(store);
  const recordsAfterUnmount = store.getSource().size();
  // only User:u0 (parent-retained) + ROOT should remain
  const userStillThere = store.getSource().get(userId) !== undefined;
  const connectionCollected = recordsAfterUnmount < recordsWhileSubscribed;

  return {
    scenario: "retention-while-subscribed",
    seenRecords: seen,
    survivedWhileSubscribed,
    recordsWhileSubscribed,
    recordsAfterUnmount,
    connectionCollected,
    userStillThere,
  };
}

const out = { label: LABEL, relayPath: RELAY_PATH, messagesPerRoom: MESSAGES_PER_ROOM };
out.retention = scenarioRetention();
out.releaseBuffer0 = scenarioRelease(2000, 0);
out.releaseBuffer10 = scenarioRelease(2000, 10); // yoshi's actual default
console.log(JSON.stringify(out, null, 2));
