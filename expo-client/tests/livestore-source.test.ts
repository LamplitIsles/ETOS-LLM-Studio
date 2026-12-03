import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TimelineSource, type SavedScope, type TimelineDependencies, type TimelineStore } from '../src/cfl/livestore/source';
import { StoreCoordinator } from '../src/cfl/livestore/store-coordinator';
import { openAfterBoot } from '../src/cfl/livestore/boot';
import { scopeFetcher } from '../src/cfl/livestore/sync-fetch';
import type { ApiTransport } from '../src/cfl/transport';
import type { Recent, SyncRow } from '../src/cfl/livestore/recent';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const scope = (sessionId = 's', generation = 'g'): SavedScope => ({ sessionId, generation, storeId: `${sessionId}-${generation}`, ready: false });
const row = (n: number, sessionId = 's'): SyncRow => ({ id: JSON.stringify([sessionId, `m${n}`, -1]), sessionId, messageId: `m${n}`, orderKey: String(n).padStart(6, '0'), segmentIndex: -1, createdAt: n, turnId: null, operationId: null, role: 'user', text: String(n), renderJson: '{}' });

for (const change of ['generation', 'session'] as const) test(`${change} change cancels old boot network while new store waits for release`, async () => {
  const boot = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), released = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const database = new DatabaseSync(':memory:');
  const oldScope = scope('s', 'old'), newScope = change === 'generation' ? scope('s', 'new') : scope('other', 'new');
  const shown: Array<{ session: string; generation: string | undefined; ids: string[]; durable: boolean }> = [];
  const events: string[] = [], recentSignals: AbortSignal[] = [];
  let desired = oldScope, requestSignal: AbortSignal | undefined, reauthorized = 0, calls = 0;
  const transport = { origin: 'https://fixture.invalid', async request(_path, init) {
    requestSignal = init?.signal ?? undefined; events.push('network-start'); started.resolve();
    return new Promise<Response>((_resolve, reject) => requestSignal!.addEventListener('abort', () => { events.push('network-abort'); reject(Error('network aborted')); }));
  }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const source = new TimelineSource({
    async load() { return null; }, async save() {}, async clear() {}, async denied() { throw Error('unexpected denial'); },
    async recent(signal) { recentSignals.push(signal); calls++; return { ...desired, rows: [], truncated: false }; },
    async open(opened, signal, rejected, reauthorize) {
      if (opened.generation === 'old') {
        const fetcher = scopeFetcher(transport, signal, rejected, reauthorize);
        void fetcher('https://fixture.invalid/api/chat/sync', { signal: new AbortController().signal }).catch(() => {});
        signal.addEventListener('abort', () => { rejected(); reauthorize(); });
        const old = await openAfterBoot(signal, async () => {
          events.push('boot-start'); await boot.promise; events.push('boot-settled');
          return { async shutdownPromise() { events.push('shutdown'); } };
        }, async () => { events.push('close-wait'); closing.resolve(); await release.promise; database.close(); events.push('released'); released.resolve(); });
        return { watch() { throw Error('old scope must never publish'); }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, close: old.shutdown };
      }
      events.push('new-open');
      return { watch(_, update) { update([row(9, opened.sessionId)]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} };
    },
  });
  source.start((value, durable) => { if (value) shown.push({ session: value.sessionId, generation: value.scope?.generation, ids: value.rows.map(item => item.messageId), durable }); }, () => {}, () => { reauthorized++; });
  await started.promise; await tick();
  try {
    source.sessionChanged('s'); await tick();
    assert.equal(requestSignal?.aborted, false, 'same session must not cancel the active store');
    desired = newScope;
    if (change === 'generation') await source.refresh(); else source.sessionChanged('other');
    await tick();
    assert.equal(requestSignal?.aborted, true, 'old network must be cancelled immediately');
    assert.equal(reauthorized, 0, 'the revision fence must precede synchronous abort callbacks');
    assert.equal(recentSignals.at(-1)?.aborted, false, 'current recent discovery remains valid');
    assert.equal(events.includes('new-open'), false); assert.equal(events.includes('boot-settled'), false);
    assert.equal(database.prepare('SELECT 1 AS value').get()?.value, 1, 'cancellation must not close SQLite during boot');
    boot.resolve(); await closing.promise;
    assert.equal(events.includes('new-open'), false, 'new store waits for actual release');
    assert.equal(database.prepare('SELECT 1 AS value').get()?.value, 1);
    release.resolve(); await tick(); await tick();
    assert.throws(() => database.prepare('SELECT 1'), /database is not open/i);
    assert.deepEqual(events, ['network-start', 'boot-start', 'network-abort', 'boot-settled', 'shutdown', 'close-wait', 'released', 'new-open']);
    assert.deepEqual(shown.at(-1), { session: newScope.sessionId, generation: newScope.generation, ids: ['m9'], durable: true });
    assert.equal(shown.some(item => item.generation === 'old' && item.durable), false);
    assert.equal(calls, 3);
  } finally { boot.resolve(); release.resolve(); source.stop(); await released.promise; }
});

test('old session retry timer cannot block a new session retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let desired = scope('s', 'old'), oldOpens = 0, newOpens = 0;
  const source = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { ...desired, rows: [], truncated: false }; },
    async open(value) {
      if (value.sessionId === 's') { oldOpens++; throw Error('old failed'); }
      if (++newOpens === 1) throw Error('new failed');
      return { watch(_, update) { update([]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() {} };
    },
  });
  source.start(() => {}, () => {});
  try {
    await tick(); await tick(); assert.equal(oldOpens, 1);
    desired = scope('other', 'new'); source.sessionChanged('other'); await tick(); await tick();
    assert.equal(newOpens, 1); t.mock.timers.tick(5000); await tick(); await tick();
    assert.equal(newOpens, 2);
  } finally { source.stop(); }
});
function fixture() {
  const emissions: Array<{ rows: readonly SyncRow[]; sessionId: string; hasOlder: boolean; durable: boolean }> = [];
  let data: SyncRow[] = [], update: ((rows: readonly SyncRow[]) => void) | undefined, limit = 0, closed = 0, cleared = 0, denied = 0;
  let saved: SavedScope | null = null;
  let resolveRecent!: (r: Recent) => void;
  const recent = new Promise<Recent>(resolve => { resolveRecent = resolve; });
  const store: TimelineStore = { watch(n, cb) { limit = n; update = cb; cb([...data].reverse().slice(0, n + 1)); return () => { if (update === cb) update = undefined; }; },
    watchOperations() { return () => {}; }, hasOperation() { return false; }, contains(rows) { return rows.every(r => data.some(v => JSON.stringify(v) === JSON.stringify(r))); }, async close() { closed++; } };
  const deps: TimelineDependencies = { async load() { return saved; }, async save(v) { saved = v; }, async clear() { saved = null; cleared++; },
    recent: () => recent, async open() { return store; }, async denied() { denied++; } };
  const source = new TimelineSource(deps);
  source.start((v, durable) => { if (v) emissions.push({ ...v, rows: v.rows as SyncRow[], durable }); }, () => {});
  return { source, deps, emissions, resolveRecent, set(rows: SyncRow[]) { data = rows; update?.([...data].reverse().slice(0, limit + 1)); }, saved: () => saved, closed: () => closed, cleared: () => cleared, denied: () => denied };
}
test('recent preview remains until the same rows are materialized; older page queries are bounded', async () => {
  const h = fixture(); const all = Array.from({ length: 35 }, (_, i) => row(i));
  h.resolveRecent({ ...scope(), rows: all.slice(-30), truncated: true }); await tick(); await tick();
  assert.deepEqual(h.emissions.at(-1)?.rows, all.slice(-30)); assert.equal(h.emissions.at(-1)?.durable, false);
  h.set(all.slice(0, 10)); assert.equal(h.emissions.at(-1)?.durable, false);
  h.set(all); assert.deepEqual(h.emissions.at(-1)?.rows, all.slice(-30)); assert.equal(h.emissions.at(-1)?.durable, true); assert.equal(h.emissions.at(-1)?.hasOlder, true);
  await h.source.loadOlder(); assert.deepEqual(h.emissions.at(-1)?.rows, all); assert.equal(h.emissions.at(-1)?.hasOlder, false);
  await tick(); assert.equal(h.saved()?.ready, true); h.source.stop(); await tick(); assert.equal(h.closed(), 1);
});
test('switching session discards a late recent response and revocation clears saved scope', async () => {
  const h = fixture(); h.source.sessionChanged('new'); h.resolveRecent({ ...scope('s'), rows: [row(1)], truncated: false });
  await tick(); await tick(); assert.equal(h.emissions.at(-1)?.sessionId, 'new'); assert.equal(h.emissions.some(v => v.rows.length), false);
  await h.source.revoke(); assert.equal(h.cleared(), 1); assert.equal(h.denied(), 1);
});
test('a store that finishes opening after stop is closed and never publishes', async () => {
  const h = fixture(); let finish!: (s: TimelineStore) => void; let close = 0;
  h.deps.open = () => new Promise(resolve => { finish = resolve; });
  h.resolveRecent({ ...scope(), rows: [row(1)], truncated: false }); await tick(); await tick();
  h.source.stop(); finish({ watch() { throw Error('must not subscribe'); }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return false; }, async close() { close++; } });
  await tick(); assert.equal(close, 1); assert.equal(h.emissions.at(-1)?.durable, false);
});
test('a settled boot failure retains the normal open retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let opens = 0, closed = 0;
  const source = new TimelineSource({ async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { ...scope(), rows: [], truncated: false }; },
    async open() {
      if (++opens === 1) throw Error('boot failed');
      return { watch(_, update) { update([]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() { closed++; } };
    },
  });
  source.start(() => {}, () => {});
  try {
    await tick(); await tick(); assert.equal(opens, 1);
    t.mock.timers.tick(5000); await tick(); await tick(); assert.equal(opens, 2);
  } finally { source.stop(); await tick(); }
  assert.equal(closed, 1);
});
test('a failing pending subscription is released and reopened without an uncaught microtask error', async () => {
  let opens = 0, closes = 0, pageReleased = 0, operationReleased = 0, operationAttempts = 0;
  const source = new TimelineSource({
    async load() { return { ...scope(), ready: true }; }, async save() {}, async clear() {}, async denied() {}, async recent() { throw Error('offline'); },
    async open() { opens++; return {
      watch(_, update) { update([]); return () => { pageReleased++; }; },
      watchOperations() { if (++operationAttempts === 2) throw Error('subscribe failed'); return () => { operationReleased++; }; },
      hasOperation() { return false; }, contains() { return true; }, async close() { closes++; },
    }; },
  });
  source.start(() => {}, () => {}); source.setPending('s', ['one']);
  await tick(); await tick();
  source.setPending('s', ['one', 'two']); await tick(); await tick(); await tick();
  try { assert.equal(operationReleased, 1); assert.equal(pageReleased, 1); assert.equal(closes, 1); assert.equal(opens, 2); assert.equal(operationAttempts, 3); }
  finally { source.stop(); }
});
test('old stream rejection rediscovers a changed generation without revoking and coalesces retries', async () => {
  const oldScope = scope('s', 'old'), newScope = scope('s', 'new');
  const oldRow = row(1), newRow = row(2); let reads = 0, denied = 0, cleared = 0, resolveNew!: (value: Recent) => void;
  const pending = new Promise<Recent>(resolve => { resolveNew = resolve; });
  const rejections: Array<() => void> = []; const shown: Array<{ ids: string[]; durable: boolean }> = [];
  const deps: TimelineDependencies = {
    async load() { return null; }, async save() {}, async clear() { cleared++; }, async denied() { denied++; },
    recent() { reads++; return reads === 1 ? Promise.resolve({ ...oldScope, rows: [oldRow], truncated: false }) : pending; },
    async open(opened, _signal, rejected) { rejections.push(rejected); return { watch(_, update) { update(opened.generation === 'new' ? [newRow] : []); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains(rows) { return opened.generation === 'new' && rows.every(item => item.id === newRow.id); }, async close() {} }; },
  };
  const source = new TimelineSource(deps);
  source.start((value, durable) => { if (value?.rows.length) shown.push({ ids: value.rows.map(item => item.messageId), durable }); }, () => { throw Error('must retain auth'); });
  await tick(); await tick(); assert.equal(reads, 1); assert.equal(rejections.length, 1);
  rejections[0](); rejections[0](); rejections[0](); assert.equal(reads, 2);
  resolveNew({ ...newScope, rows: [newRow], truncated: false }); await tick(); await tick();
  assert.deepEqual(shown.at(-1), { ids: ['m2'], durable: true }); assert.equal(denied, 0); assert.equal(cleared, 0);
  rejections[0](); await tick(); assert.equal(reads, 2);
  source.stop();
});

test('a new source waits for the old instance to finish closing the same store', async () => {
  const coordinator = new StoreCoordinator();
  let release!: () => void, closing!: () => void, opens = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { closing = resolve; });
  const makeSource = () => new TimelineSource({
    async load() { return null; }, async save() {}, async clear() {}, async denied() {},
    async recent() { return { ...scope(), rows: [], truncated: false }; },
    open(value, signal) { return coordinator.open(value.storeId, signal, async () => {
      const instance = ++opens;
      return { watch(_, update) { update([]); return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return true; }, async close() { if (instance === 1) { closing(); await held; } } };
    }); },
  });
  const first = makeSource(), second = makeSource();
  first.start(() => {}, () => {}); await tick(); await tick(); assert.equal(opens, 1);
  first.stop(); await started;
  second.start(() => {}, () => {}); await tick(); await tick(); assert.equal(opens, 1);
  release(); await tick(); await tick(); assert.equal(opens, 2);
  second.stop();
});
