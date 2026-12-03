import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createStorePromise } from '@livestore/livestore';
import { Effect } from '@livestore/utils/effect';
import { chatSchema } from '../src/cfl/livestore/chat-events';
import { openAfterBoot } from '../src/cfl/livestore/boot';
import { withCloseBarrier } from '../src/cfl/livestore/close-barrier';
import { StoreCoordinator } from '../src/cfl/livestore/store-coordinator';
import { scopeFetcher } from '../src/cfl/livestore/sync-fetch';
import { nativeTransport, type ApiTransport } from '../src/cfl/transport';
import type { TimelineStore } from '../src/cfl/livestore/source';

test('cancel during actual LiveStore boot leaves SQLite open until failure settles and releases', async () => {
  const reached = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const events: string[] = [];
  const adapter = (() => Effect.gen(function* () {
    const open = (kind: string) => Effect.acquireRelease(Effect.sync(() => { events.push(`open:${kind}`); return new DatabaseSync(':memory:'); }), db => Effect.sync(() => { db.close(); events.push(`close:${kind}`); }));
    yield* open('state'); reached.resolve(); yield* Effect.promise(() => proceed.promise);
    const eventlog = yield* open('eventlog'); events.push('query:eventlog');
    eventlog.prepare('select name from sqlite_master').all();
    return yield* Effect.die(new Error('boot fixture failure'));
  })) as never;
  const barrier = withCloseBarrier(adapter), abort = new AbortController();
  const opening = openAfterBoot(abort.signal, closeSignal => createStorePromise({ adapter: barrier.adapter, schema: chatSchema, storeId: 'boot-fixture', disableDevtools: true, signal: closeSignal, logLevel: 'None' }), barrier.wait);
  await reached.promise; abort.abort();
  assert.deepEqual(events, ['open:state']);
  proceed.resolve(); await assert.rejects(opening, /boot fixture failure/);
  assert.deepEqual(events, ['open:state', 'open:eventlog', 'query:eventlog', 'close:eventlog', 'close:state']);
});

test('an already cancelled scope never starts boot', async () => {
  const abort = new AbortController(); abort.abort(); let creates = 0, waits = 0;
  await assert.rejects(openAfterBoot(abort.signal, async () => { creates++; return { async shutdownPromise() {} }; }, async () => { waits++; }), /session_changed/);
  assert.equal(creates, 0); assert.equal(waits, 0);
});

test('a cancelled successful boot holds the same-store coordinator through actual close', async () => {
  const boot = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const coordinator = new StoreCoordinator(), abort = new AbortController();
  const events: string[] = [];
  const create = async (): Promise<TimelineStore> => {
    const acquired = await openAfterBoot(abort.signal, async () => {
      events.push('boot'); await boot.promise;
      return { async shutdownPromise() { events.push('shutdown'); } };
    }, async () => { events.push('waiting-release'); closed.resolve(); await release.promise; events.push('released'); });
    return { watch() { return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return false; }, close: acquired.shutdown };
  };
  const first = coordinator.open('same', abort.signal, create);
  await Promise.resolve(); abort.abort();
  let secondOpened = false;
  const second = coordinator.open('same', new AbortController().signal, async () => {
    secondOpened = true; events.push('second-open');
    return { watch() { return () => {}; }, watchOperations() { return () => {}; }, hasOperation() { return false; }, contains() { return false; }, async close() {} };
  });
  boot.resolve(); await closed.promise; assert.equal(secondOpened, false);
  release.resolve(); await assert.rejects(first, /session_changed/);
  const next = await second; assert.equal(secondOpened, true); await next.close();
  assert.deepEqual(events, ['boot', 'shutdown', 'waiting-release', 'released', 'second-open']);
});

test('scope and provider cancellation stop network work and suppress stale callbacks', async () => {
  const scope = new AbortController(), provider = new AbortController();
  let calls = 0, denied = 0, reauth = 0, requestSignal: AbortSignal | null | undefined;
  const response = Promise.withResolvers<Response>();
  const transport = { origin: 'https://fixture.invalid', async request(_path, init) { calls++; requestSignal = init?.signal; return response.promise; }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const fetcher = scopeFetcher(transport, scope.signal, () => { denied++; }, () => { reauth++; });
  const pending = fetcher('https://fixture.invalid/api/chat/sync', { signal: provider.signal });
  assert.equal(calls, 1); scope.abort(); assert.equal(requestSignal?.aborted, true);
  response.resolve(new Response(null, { status: 403 })); await assert.rejects(pending, /session_changed/);
  await assert.rejects(fetcher('https://fixture.invalid/api/chat/sync'), /session_changed/);
  assert.equal(calls, 1); assert.equal(denied, 0); assert.equal(reauth, 0);
  const scope2 = new AbortController(), provider2 = new AbortController();
  const held = Promise.withResolvers<Response>();
  const other = { ...transport, async request(_path: string, init?: RequestInit) { requestSignal = init?.signal; return held.promise; } };
  const next = scopeFetcher(other, scope2.signal, () => { denied++; }, () => { reauth++; })('https://fixture.invalid/api/chat/sync', { signal: provider2.signal });
  provider2.abort(); assert.equal(requestSignal?.aborted, true); held.resolve(new Response(null, { status: 401 }));
  await assert.rejects(next, /session_changed/); assert.equal(denied, 0);
  requestSignal = undefined;
  await assert.rejects(scopeFetcher(other, scope2.signal, () => {}, () => {})('https://fixture.invalid/api/chat/sync', { signal: provider2.signal }), /session_changed/);
  assert.equal(requestSignal, undefined);
});

test('cancellation during token acquisition does not start a native sync fetch', async () => {
  const token = Promise.withResolvers<string>(), entered = Promise.withResolvers<void>();
  let calls = 0;
  const transport = nativeTransport('https://fixture.invalid', { tokenFor() { entered.resolve(); return token.promise; } } as never, async () => { calls++; return new Response(); });
  const abort = new AbortController();
  const request = scopeFetcher(transport, abort.signal, () => {}, () => {})('https://fixture.invalid/api/chat/sync');
  await entered.promise; abort.abort(); token.resolve('fixture-token');
  await assert.rejects(request, /session_changed/); assert.equal(calls, 0);
});
