/**
 * PJM-1430 runtime memory experiment — Scenario D (live-subscription stress).
 *
 * The base experiment runs GC only AFTER dispose(), so markReferences marks
 * nothing during the looped scenarios. This scenario keeps subscriptions LIVE
 * while GC runs, repeatedly, to (1) exercise markReferences under load every
 * cycle, (2) confirm that while subscribed records are retained, and (3) confirm
 * that disposing the subscription releases them and heap returns to baseline.
 *
 * Two sub-tests:
 *   D1 churn-with-live-sub: each cycle mounts a NEW room's connection fragment,
 *     runs GC WHILE it is subscribed (markReferences active), then disposes it +
 *     GC. Distinct ids per cycle. Expect: bounded record count + flat heap over
 *     2000 cycles (the live-sub retention is released on dispose -> no leak).
 *   D2 accumulate-then-release: mount K rooms and KEEP all subscriptions live,
 *     GC after each mount (record count must grow ~linearly = correct working
 *     set held by live subs), then dispose ALL + GC -> must collapse to baseline.
 *
 * Usage: node --expose-gc relay-gc-mem-experiment-D.cjs <relay-runtime-path> <label>
 */
const RELAY_PATH = process.argv[2];
const LABEL = process.argv[3] || RELAY_PATH;
const relay = require(RELAY_PATH);
const { Environment, Network, Observable, RecordSource, Store, createOperationDescriptor, createReaderSelector } = relay;

const MESSAGES_PER_ROOM = 300;
const scalar = (name) => ({ alias: null, args: null, kind: "ScalarField", name, storageKey: null });

function makeArtifacts(i) {
  const userId = `u${i}`;
  const nodeArg = [{ kind: "Literal", name: "id", value: userId }];
  const storageKey = `node(id:"${userId}")`;
  const messagesConnectionNormalization = {
    alias: null, args: null, concreteType: "MessageConnection", kind: "LinkedField", name: "messages", plural: false, storageKey: null,
    selections: [scalar("__typename"), {
      alias: null, args: null, concreteType: "MessageEdge", kind: "LinkedField", name: "edges", plural: true, storageKey: null,
      selections: [scalar("__typename"), {
        alias: null, args: null, concreteType: "Message", kind: "LinkedField", name: "node", plural: false, storageKey: null,
        selections: [scalar("__typename"), scalar("id"), scalar("body")] }] }],
  };
  const nodeField = (selections) => ({ alias: null, args: nodeArg, concreteType: "User", kind: "LinkedField", name: "node", plural: false, storageKey, selections });
  const FullQuery = {
    fragment: { argumentDefinitions: [], kind: "Fragment", metadata: null, name: `FullQuery${i}`, selections: [nodeField([scalar("__typename"), scalar("id"), scalar("name")])], type: "Query", abstractKey: null },
    kind: "Request",
    operation: { argumentDefinitions: [], kind: "Operation", name: `FullQuery${i}`, selections: [nodeField([scalar("__typename"), scalar("id"), scalar("name"), messagesConnectionNormalization])] },
    params: { cacheID: `full-${i}`, id: null, metadata: {}, name: `FullQuery${i}`, operationKind: "query", text: `q${i}` },
  };
  const UserMessagesFragment = {
    argumentDefinitions: [], kind: "Fragment", metadata: null, name: `UserMessages${i}`, type: "User", abstractKey: null,
    selections: [scalar("id"), {
      alias: null, args: null, concreteType: "MessageConnection", kind: "LinkedField", name: "messages", plural: false, storageKey: null,
      selections: [{ alias: null, args: null, concreteType: "MessageEdge", kind: "LinkedField", name: "edges", plural: true, storageKey: null,
        selections: [{ alias: null, args: null, concreteType: "Message", kind: "LinkedField", name: "node", plural: false, storageKey: null, selections: [scalar("id"), scalar("body")] }] }] }],
  };
  const edges = [];
  for (let j = 0; j < MESSAGES_PER_ROOM; j++) edges.push({ __typename: "MessageEdge", node: { __typename: "Message", id: `${i}-m${j}`, body: `msg ${i}-${j} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` } });
  const PAYLOAD = { node: { __typename: "User", id: userId, name: `User ${i}`, messages: { __typename: "MessageConnection", edges } } };
  return { FullQuery, UserMessagesFragment, PAYLOAD, userId };
}
const runGcSync = (store) => store.__gc();
function heapMB() { global.gc(); global.gc(); return +(process.memoryUsage().heapUsed / 1048576).toFixed(2); }
function mkEnv(buf) {
  const store = new Store(new RecordSource(), { gcReleaseBufferSize: buf });
  const environment = new Environment({ network: Network.create(() => Observable.create(() => { throw new Error("no net"); })), store });
  return { store, environment };
}

// D1: churn — GC runs WHILE the (single, current) subscription is live each cycle.
function d1(CYCLES, buf) {
  const { store, environment } = mkEnv(buf);
  const samples = [];
  let survivedWhileLiveCount = 0;
  for (let i = 0; i < CYCLES; i++) {
    const { FullQuery, UserMessagesFragment, PAYLOAD, userId } = makeArtifacts(i);
    const fullOp = createOperationDescriptor(FullQuery, {});
    environment.commitPayload(fullOp, PAYLOAD);
    const fullRetain = environment.retain(fullOp);
    const snapshot = environment.lookup(createReaderSelector(UserMessagesFragment, userId, {}, fullOp.request));
    const sub = environment.subscribe(snapshot, () => {});
    // release the owning op but keep the subscription LIVE, then GC:
    fullRetain.dispose();
    runGcSync(store); // markReferences must keep this room alive because sub is live
    const liveSize = store.getSource().size();
    const reread = environment.lookup(createReaderSelector(UserMessagesFragment, userId, {}, fullOp.request));
    if (!reread.isMissingData) survivedWhileLiveCount++;
    // now unmount + GC:
    sub.dispose();
    runGcSync(store);
    if (i % Math.max(1, Math.floor(CYCLES / 15)) === 0 || i === CYCLES - 1)
      samples.push({ cycle: i, liveSize, afterDispose: store.getSource().size(), heapMB: heapMB() });
  }
  return { test: `D1 churn-with-live-sub (buffer=${buf})`, cycles: CYCLES, survivedWhileLiveCount, finalRecords: store.getSource().size(), samples };
}

// D2: accumulate K live subscriptions, then release all.
function d2(K, buf) {
  const { store, environment } = mkEnv(buf);
  const subs = [], retains = [];
  const growth = [];
  for (let i = 0; i < K; i++) {
    const { FullQuery, UserMessagesFragment, PAYLOAD, userId } = makeArtifacts(i);
    const fullOp = createOperationDescriptor(FullQuery, {});
    environment.commitPayload(fullOp, PAYLOAD);
    retains.push(environment.retain(fullOp));
    const snapshot = environment.lookup(createReaderSelector(UserMessagesFragment, userId, {}, fullOp.request));
    subs.push(environment.subscribe(snapshot, () => {}));
    retains[retains.length - 1].dispose(); // release owning op; sub stays live
    runGcSync(store);
    if (i % Math.max(1, Math.floor(K / 8)) === 0 || i === K - 1)
      growth.push({ mounted: i + 1, records: store.getSource().size(), heapMB: heapMB() });
  }
  const peakRecords = store.getSource().size();
  const peakHeap = heapMB();
  // release everything
  subs.forEach((s) => s.dispose());
  runGcSync(store);
  return { test: `D2 accumulate-then-release (K=${K}, buffer=${buf})`, peakRecords, peakHeap, afterReleaseAllRecords: store.getSource().size(), afterReleaseAllHeapMB: heapMB(), growth };
}

const out = { label: LABEL };
out.d1_buffer0 = d1(2000, 0);
out.d2_buffer0 = d2(200, 0);
console.log(JSON.stringify(out, null, 2));
