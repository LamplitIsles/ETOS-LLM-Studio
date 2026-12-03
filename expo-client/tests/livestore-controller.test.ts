import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatController, type ChatPort, type Pending } from '../src/cfl/chat';
import { TimelineSource, type SavedScope } from '../src/cfl/livestore/source';
import type { SyncRow } from '../src/cfl/livestore/recent';
import type { ChatView, Receipt } from '../vendor/contracts/src/index';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const operationId = '00000000-0000-4000-8000-000000000001';
const row = (n: number, op: string | null = null): SyncRow => ({ id: JSON.stringify(['s', op ?? `m${n}`, -1]), sessionId: 's', messageId: op ?? `m${n}`, orderKey: String(n).padStart(5, '0'), segmentIndex: -1, createdAt: n, turnId: null, operationId: op, role: 'user', text: `text ${n}`, renderJson: '{}' });
const view: ChatView = { version: 2, sessionId: 's', name: 'fixture', activeTurnId: null, contextUsage: { tokens: null, capacity: null }, compaction: null, messages: [], before: 'old-rpc-must-not-run', capabilities: { text: true, steer: true, stop: true, images: false } };

test('controller pages SQLite and settles confirmed operation only after durable materialization', async () => {
  let entries: Pending[] = [], data = Array.from({ length: 35 }, (_, i) => row(i));
  let publish: ((rows: readonly SyncRow[]) => void) | undefined, size = 0, history = 0, submit = 0;
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation: 'g', storeId: 'test', rows: data.slice(-30), truncated: true }; },
    async open() { return { watch(limit, cb) { size = limit; publish = cb; cb([...data].reverse().slice(0, limit + 1)); return () => { if (publish === cb) publish = undefined; }; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains(rows) { return rows.every(value => data.some(item => item.id === value.id)); }, async close() {} }; },
  });
  const port: ChatPort = { async history() { history++; throw Error('old history must not run'); }, async submit() { submit++; throw Error('response unknown'); }, async lookup() { return null; }, close() {} };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, { async load() { return entries; }, async save(_, next) { entries = next; } }, () => operationId,
    async (_, changed) => { changed(view); return port; }, undefined, timeline);
  await controller.start(); await tick(); await tick();
  assert.equal(controller.snapshot().localTimeline?.rows.length, 30);
  await controller.loadOlder(); assert.equal(controller.snapshot().localTimeline?.rows.length, 35); assert.equal(history, 0);
  await controller.send('hello'); assert.equal(submit, 1); assert.equal(controller.snapshot().pending.length, 1);
  data = [...data, row(35, operationId)]; publish?.([...data].reverse().slice(0, size + 1)); await tick(); await tick();
  assert.equal(controller.snapshot().pending.length, 0); assert.equal(await controller.operationStatus({ origin: 'fixture', sessionId: 's', operationId }), 'observed');
  assert.equal(submit, 1); controller.stop(); await tick();
});

test('a prior authorized cached timeline remains available when the socket is offline', async () => {
  const local = row(1); let closed = 0;
  const timeline = new TimelineSource({ async load() { return { sessionId: 's', generation: 'g', storeId: 'test', ready: true }; }, async save() {}, async clear() {}, async denied() {},
    async recent() { throw Error('offline'); }, async open() { return { watch(_, cb) { cb([local]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return false; }, async close() { closed++; } }; } });
  const controller = new ChatController('fixture', async () => { throw Error('offline'); }, { async load() { return []; }, async save() {} }, () => operationId, undefined, async () => { throw Error('offline'); }, timeline);
  await controller.start(); await tick(); await tick();
  assert.equal(controller.snapshot().connection, 'offline'); assert.deepEqual(controller.snapshot().localTimeline?.rows, [local]);
  controller.stop(); await tick(); assert.equal(closed, 1);
});

test('only the current store can settle an older off-page operation, including a late materialization', async () => {
  const late = '00000000-0000-4000-8000-000000000002';
  let entries: Pending[] = [operationId, late].map(id => ({ origin: 'fixture', sessionId: 's', operationId: id, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }));
  let generation = 'old', submit = 0, pageSubscriptions = 0;
  const callbacks = new Map<string, (ids: readonly string[]) => void>();
  const subscriptions = new Map<string, readonly string[]>();
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation, storeId: generation, rows: [], truncated: true }; },
    async open(scope) { return { watch(_, update) { pageSubscriptions++; update([]); return () => {}; }, watchOperations(ids, confirmed) { callbacks.set(scope.generation, confirmed); subscriptions.set(scope.generation, ids); return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} }; },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { submit++; throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, { async load() { return entries; }, async save(_, next) { entries = next; } }, () => operationId, async (_, changed) => { changed(view); return port; }, undefined, timeline);
  await controller.start(); await tick(); await tick();
  try {
    assert.deepEqual(subscriptions.get('old'), [operationId, late]);
    const oldConfirmed = callbacks.get('old')!;
    generation = 'new'; await timeline.refresh(); await tick(); await tick();
    oldConfirmed([operationId]); await controller.reconcile();
    assert.deepEqual(entries.map(entry => entry.operationId), [operationId, late]);
    const pagesBeforeSettlement = pageSubscriptions;
    callbacks.get('new')!([operationId]); await controller.reconcile();
    assert.deepEqual(entries.map(entry => entry.operationId), [late]);
    await tick();
    assert.deepEqual(subscriptions.get('new'), [late]);
    assert.equal(pageSubscriptions, pagesBeforeSettlement);
    callbacks.get('new')!([late]); await controller.reconcile();
    assert.deepEqual(entries, []); assert.equal(submit, 0);
  } finally { controller.stop(); }
});

test('an off-page settlement in flight is compensated if the store generation changes', async () => {
  let entries: Pending[] = [{ origin: 'fixture', sessionId: 's', operationId, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }];
  let generation = 'old', release!: () => void, writing!: () => void, saves = 0, submits = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { writing = resolve; });
  const callbacks = new Map<string, (ids: readonly string[]) => void>();
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation, storeId: generation, rows: [], truncated: true }; },
    async open(scope) { return { watch(_, update) { update([]); return () => {}; }, watchOperations(_, confirmed) { callbacks.set(scope.generation, confirmed); return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} }; },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { submits++; throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const journal = { async load() { return entries; }, async save(_: string, next: Pending[]) { if (++saves === 1) { writing(); await blocked; } entries = next; } };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, journal, () => operationId, async (_, changed) => { changed(view); return port; }, undefined, timeline);
  await controller.start(); await tick(); await tick();
  try {
    callbacks.get('old')!([operationId]); await started;
    generation = 'new'; await timeline.refresh(); await tick();
    release(); await controller.reconcile();
    assert.deepEqual(entries.map(entry => entry.operationId), [operationId]);
    callbacks.get('new')!([operationId]); await controller.reconcile();
    assert.deepEqual(entries, []); assert.equal(submits, 0);
  } finally { release(); controller.stop(); }
});

test('a queued durable settlement cannot use a newer non-durable generation preview', async () => {
  const firstId = operationId, secondId = '00000000-0000-4000-8000-000000000002';
  const first = row(1, firstId), second = row(2, secondId);
  let entries: Pending[] = [firstId, secondId].map(id => ({ origin: 'fixture', sessionId: 's', operationId: id, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }));
  let generation = 'old', newRows: SyncRow[] = [], firstPublish!: (rows: readonly SyncRow[]) => void, secondPublish!: (rows: readonly SyncRow[]) => void;
  let release!: () => void, signalWrite!: () => void, releaseCompensation!: () => void, signalCompensation!: () => void, delivery!: (receipt: Receipt) => void, saves = 0, submits = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { signalWrite = resolve; });
  const compensationBlocked = new Promise<void>(resolve => { releaseCompensation = resolve; });
  const compensating = new Promise<void>(resolve => { signalCompensation = resolve; });
  const timeline = new TimelineSource({
    async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation, storeId: generation, rows: generation === 'old' ? [first] : [second], truncated: false }; },
    async open(scope) {
      return {
        watch(_, update) { if (scope.generation === 'old') { firstPublish = update; update([first]); } else { secondPublish = update; update(newRows); } return () => {}; },
        watchOperations() { return () => {}; }, hasOperation() { return false; }, contains(rows) { return scope.generation === 'old' || rows.every(value => newRows.some(item => item.id === value.id)); },
        async close() {},
      };
    },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { submits++; throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const journal = {
    async load() { return entries; },
    async save(_origin: string, next: Pending[]) { if (++saves === 1) { signalWrite(); await blocked; } else if (saves === 2) { signalCompensation(); await compensationBlocked; } entries = next; },
  };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, journal, () => firstId, async (_, changed, _offline, onDelivery) => { delivery = onDelivery; changed(view); return port; }, undefined, timeline);
  const replacement = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, journal, () => firstId, async (_, changed) => { changed(view); return port; });
  await controller.start(); await writing;
  try {
    // Queue a second settlement of the old durable row while the first journal write is blocked.
    firstPublish([first]);
    generation = 'new'; await timeline.refresh(); await tick(); await tick();
    assert.deepEqual(controller.snapshot().localTimeline?.rows.map(value => value.operationId), [secondId]);
    const status = controller.operationStatus({ origin: 'fixture', sessionId: 's', operationId: secondId });
    let readFinished = false; void status.then(() => { readFinished = true; }); await tick(); assert.equal(readFinished, false);
    delivery({ operationId: firstId, attempt: 1, state: 'submitted', messageId: 'old-message', turnId: null, error: null });
    let replacementStarted = false;
    const starting = replacement.start().then(() => { replacementStarted = true; });
    release(); await compensating; await tick(); assert.equal(replacementStarted, false);
    releaseCompensation(); await starting; await controller.reconcile();
    assert.equal(await status, 'unknown');
    assert.deepEqual(entries.map(value => [value.operationId, value.state]), [[firstId, 'submitted'], [secondId, 'unknown']]);
    assert.deepEqual(controller.snapshot().pending.map(value => value.operationId), [firstId, secondId]);
    assert.equal(await controller.operationStatus({ origin: 'fixture', sessionId: 's', operationId: secondId }), 'unknown');
    newRows = [second]; secondPublish(newRows); await controller.reconcile();
    assert.deepEqual(controller.snapshot().pending.map(value => value.operationId), [firstId]);
    assert.equal(await controller.operationStatus({ origin: 'fixture', sessionId: 's', operationId: secondId }), 'observed');
    assert.equal(submits, 0);
  } finally { release(); releaseCompensation(); controller.stop(); replacement.stop(); }
});

test('unknown refresh requires reauthorization while cached timeline stays readable without retries', async () => {
  const local = row(1); let recentCalls = 0, socketCalls = 0, denied = 0, clears = 0;
  const syncModes: boolean[] = [];
  const pending = Object.assign(new Error('refresh_pending'), { code: 'refresh_pending' });
  const timeline = new TimelineSource({
    async load() { return { sessionId: 's', generation: 'g', storeId: 'test', ready: true }; },
    async save() {}, async clear() { clears++; }, async denied() { denied++; },
    async recent() { recentCalls++; throw pending; },
    async open(_scope, _signal, _rejected, _reauthorize, sync) {
      syncModes.push(sync);
      return { watch(_, cb) { cb([local]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return false; }, async close() {} };
    },
  });
  const controller = new ChatController('fixture', async () => { socketCalls++; throw pending; }, { async load() { return []; }, async save() {} }, () => operationId, undefined, async () => { throw pending; }, timeline);
  await controller.start(); await tick(); await tick(); await tick();
  try {
    assert.equal(controller.snapshot().failure, 'reauthorization_required');
    assert.equal(controller.snapshot().connection, 'offline');
    assert.deepEqual(controller.snapshot().localTimeline?.rows, [local]);
    assert.equal(syncModes.at(-1), false);
    await timeline.refresh(); await timeline.refresh(); await controller.loadOlder();
    assert.equal(recentCalls, 1); assert.equal(socketCalls, 1); assert.equal(denied, 0); assert.equal(clears, 0);
    assert.deepEqual(controller.snapshot().localTimeline?.rows, [local]);
  } finally { controller.stop(); }
});

test('failed generation-change compensation leaves the journal uncertain and never resends', async () => {
  let entries: Pending[] = [{ origin: 'fixture', sessionId: 's', operationId, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }];
  let generation = 'old', saves = 0, submits = 0, release!: () => void, signalWrite!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { signalWrite = resolve; });
  const first = row(1, operationId);
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation, storeId: generation, rows: generation === 'old' ? [first] : [], truncated: false }; },
    async open(scope) { return { watch(_, update) { update(scope.generation === 'old' ? [first] : []); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} }; },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { submits++; throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const journal = {
    async load() { return entries; }, async save(_, next) { if (++saves === 1) { signalWrite(); await blocked; entries = next; } else throw Error('compensation failed'); },
  } satisfies import('../src/cfl/chat').PendingStore;
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, journal, () => operationId, async (_, changed) => { changed(view); return port; }, undefined, timeline);
  const replacement = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, journal, () => operationId, async (_, changed) => { changed(view); return port; });
  await controller.start(); await writing;
  try {
    generation = 'new'; await timeline.refresh(); await tick();
    release(); await controller.reconcile();
    assert.deepEqual(entries, []); // The failed compensation leaves the durable result uncertain.
    assert.deepEqual(controller.snapshot().pending.map(value => value.operationId), [operationId]);
    await assert.rejects(controller.send('another'), /journal_uncertain/);
    await replacement.start();
    await assert.rejects(replacement.send('another'), /journal_uncertain/);
    assert.equal(submits, 0);
  } finally { release(); controller.stop(); replacement.stop(); }
});

for (const state of ['submitted', 'failed'] as const) for (const visible of [false, true]) test(`a ${state} receipt survives a blocked write across generation change (old row visible: ${visible})`, async () => {
  let entries: Pending[] = [{ origin: 'fixture', sessionId: 's', operationId, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }];
  let generation = 'old', delivery!: (receipt: Receipt) => void, publishOld!: (rows: readonly SyncRow[]) => void, release!: () => void, writing!: () => void, saves = 0, submits = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { writing = resolve; });
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation, storeId: generation, rows: [], truncated: false }; },
    async open(scope) { return { watch(_, update) { if (scope.generation === 'old') publishOld = update; update([]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} }; },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { submits++; throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, {
    async load() { return entries; }, async save(_, next) { if (++saves === 1) { writing(); await blocked; } entries = next; },
  }, () => operationId, async (_, changed, _offline, onDelivery) => { delivery = onDelivery; changed(view); return port; }, undefined, timeline);
  await controller.start(); await tick(); await tick();
  let unsubscribe = () => {};
  try {
    const receipt: Receipt = { operationId, attempt: 1, state, messageId: state === 'submitted' ? 'confirmed' : null, turnId: null, error: state === 'failed' ? 'rejected' : null };
    if (visible) {
      let delivered = false;
      unsubscribe = controller.subscribe(snapshot => { if (!delivered && snapshot.localTimeline?.rows.some(value => value.operationId === operationId)) { delivered = true; delivery(receipt); } });
      publishOld([row(1, operationId)]);
    } else delivery(receipt);
    await started; generation = 'new'; await timeline.refresh(); await tick(); release(); await controller.reconcile();
    assert.equal(entries[0]?.state, state);
    assert.equal(await controller.operationStatus({ origin: 'fixture', sessionId: 's', operationId }), state);
    assert.equal(submits, 0);
  } finally { unsubscribe(); release(); controller.stop(); }
});

for (const change of ['session', 'revoked'] as const) test(`a blocked receipt does not cross ${change} isolation`, async () => {
  let entries: Pending[] = [{ origin: 'fixture', sessionId: 's', operationId, text: 'pending', createdAt: 1, state: 'unknown', deliveryVersion: 2 }];
  let changeView!: (value: ChatView) => void, disconnect!: (error: Error) => void, delivery!: (receipt: Receipt) => void, release!: () => void, writing!: () => void, saves = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { writing = resolve; });
  const timeline = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { sessionId: 's', generation: 'g', storeId: 'test', rows: [], truncated: false }; },
    async open() { return { watch(_, update) { update([]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} }; },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { throw Error('unused'); }, async lookup() { return null; }, close() {} };
  const controller = new ChatController('fixture', async () => ({ close() {} }) as WebSocket, {
    async load() { return entries; }, async save(_, next) { if (++saves === 1) { writing(); await blocked; } entries = next; },
  }, () => operationId, async (_, changed, offline, onDelivery) => { changeView = changed; disconnect = offline; delivery = onDelivery; changed(view); return port; }, undefined, timeline);
  await controller.start(); await tick(); await tick();
  try {
    delivery({ operationId, attempt: 1, state: 'submitted', messageId: 'confirmed', turnId: null, error: null });
    await started;
    if (change === 'session') changeView({ ...view, sessionId: 'other' });
    else disconnect(Object.assign(new Error('revoked'), { code: 'authorization_required' }));
    release(); await controller.reconcile();
    assert.equal(entries[0]?.state, 'unknown');
    assert.equal(controller.snapshot().pending.length, 0);
    if (change === 'revoked') assert.equal(controller.snapshot().failure, 'access_denied');
  } finally { release(); controller.stop(); }
});

test('reauthorization keeps the saved timeline available while recent is unavailable', async () => {
  const local = row(1), next = row(2);
  let reauthorize!: () => void, publish!: (rows: readonly SyncRow[]) => void;
  let reads = 0, denied = 0, closed = 0, unavailable = false;
  let saved: SavedScope | null = null, generation = 'g', rows = [local];
  const syncModes: boolean[] = [];
  const makeTimeline = () => new TimelineSource({
    async load() { return saved; }, async save(scope) { saved = scope; }, async clear() { saved = null; }, async denied() { denied++; },
    async recent() {
      reads++;
      if (unavailable) throw Error('recent 503');
      return { sessionId: 's', generation, storeId: generation, rows, truncated: false };
    },
    async open(scope, _signal, _rejected, authPending, sync) {
      syncModes.push(sync); if (sync) reauthorize = authPending;
      return {
        watch(_, update) { publish = update; update([...rows].reverse()); return () => {}; },
        watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return scope.generation === generation; },
        async close() {},
      };
    },
  });
  const port: ChatPort = { async history() { throw Error('unused'); }, async submit() { throw Error('unused'); }, async lookup() { return null; }, close() { closed++; } };
  const makeController = (timeline: TimelineSource) => new ChatController('fixture', async () => ({ close() {} }) as WebSocket, { async load() { return []; }, async save() {} }, () => operationId,
    async (_, changed) => { changed(view); return port; }, undefined, timeline);
  const timeline = makeTimeline(), controller = makeController(timeline);
  const restoredTimeline = makeTimeline(), restored = makeController(restoredTimeline);
  await controller.start(); await tick(); await tick();
  try {
    assert.equal(controller.snapshot().connection, 'online');
    reauthorize(); await tick(); await tick();
    assert.equal(controller.snapshot().failure, 'reauthorization_required');
    assert.deepEqual(controller.snapshot().localTimeline?.rows, [local]);
    assert.equal(syncModes.at(-1), false); assert.equal(closed, 1); assert.equal(denied, 0);
    const before = reads; await timeline.refresh(); await timeline.refresh(); await controller.loadOlder();
    assert.equal(reads, before); assert.deepEqual(controller.snapshot().localTimeline?.rows, [local]);

    // Successful sign-in replaces the paused controller while discovery is unavailable.
    unavailable = true;
    controller.stop();
    await restored.start(); await tick(); await tick();
    assert.ok(reads > before);
    assert.deepEqual(restored.snapshot().localTimeline?.rows, [local]);
    assert.equal(syncModes.at(-1), true);

    unavailable = false;
    await restoredTimeline.refresh();
    rows = [local, next]; publish([next, local]);
    assert.deepEqual(restored.snapshot().localTimeline?.rows, [local, next]);

    generation = 'new'; rows = [next];
    await restoredTimeline.refresh(); await tick();
    assert.equal(restored.snapshot().localTimeline?.scope?.generation, 'new');
    assert.deepEqual(restored.snapshot().localTimeline?.rows, [next]);
  } finally { controller.stop(); restored.stop(); }
});
