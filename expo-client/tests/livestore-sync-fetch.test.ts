import assert from 'node:assert/strict';
import test from 'node:test';
import { scopeFetcher } from '../src/cfl/livestore/sync-fetch';
import type { ApiTransport } from '../src/cfl/transport';
import { makeCflSyncBackend } from '../src/cfl/livestore-sync';
import { Effect, FetchHttpClient, KeyValueStore, Option, Stream } from '@livestore/utils/effect';

function countAbortListeners(signal: AbortSignal) {
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => { if (args[0] === 'abort' && args[1]) listeners.add(args[1]); return add(...args); }) as AbortSignal['addEventListener'];
  signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => { if (args[0] === 'abort' && args[1]) listeners.delete(args[1]); return remove(...args); }) as AbortSignal['removeEventListener'];
  return () => listeners.size;
}

test('a failed request releases its scope and provider cancellation listeners', async t => {
  const original = AbortSignal.any;
  // RN's installed implementation registers strong listeners until a source aborts.
  AbortSignal.any = signals => {
    const controller = new AbortController();
    const cleanup: Array<() => void> = [];
    for (const signal of signals) {
      const abort = () => { controller.abort(signal.reason); cleanup.forEach(fn => fn()); };
      signal.addEventListener('abort', abort); cleanup.push(() => signal.removeEventListener('abort', abort));
    }
    return controller.signal;
  };
  t.after(() => { AbortSignal.any = original; });
  const scope = new AbortController(), provider = new AbortController();
  const scopeListeners = countAbortListeners(scope.signal), providerListeners = countAbortListeners(provider.signal);
  const transport = { origin: 'https://fixture.invalid', async request() { throw Error('network failure'); }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const fetcher = scopeFetcher(transport, scope.signal, () => {}, () => {});
  for (let i = 0; i < 10; i++) {
    await assert.rejects(fetcher('https://fixture.invalid/api/chat/sync', { signal: provider.signal }), /network failure/);
    assert.equal(scopeListeners(), 0); assert.equal(providerListeners(), 0);
  }
  await assert.rejects(fetcher('https://fixture.invalid/api/chat/sync'), /network failure/);
  await assert.rejects(fetcher('https://fixture.invalid/api/chat/sync', { signal: scope.signal }), /network failure/);
  assert.equal(scopeListeners(), 0);
  assert.equal(provider.signal.aborted, false);
});

test('HEAD and empty responses release both listeners even if Expo exposes a HEAD body', async () => {
  const scope = new AbortController(), provider = new AbortController();
  const scopeListeners = countAbortListeners(scope.signal), providerListeners = countAbortListeners(provider.signal);
  let rejected = 0, response = new Response(new ReadableStream(), { status: 403 });
  const transport = { origin: 'https://fixture.invalid', async request() { return response; }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const fetcher = scopeFetcher(transport, scope.signal, () => { rejected++; }, () => {});
  await fetcher('https://fixture.invalid/api/chat/sync', { method: 'HEAD', signal: provider.signal });
  assert.equal(rejected, 1); assert.equal(scopeListeners(), 0); assert.equal(providerListeners(), 0);
  response = new Response(null, { status: 204 });
  await fetcher('https://fixture.invalid/api/chat/sync', { signal: provider.signal });
  assert.equal(scopeListeners(), 0); assert.equal(providerListeners(), 0);
});

for (const source of ['scope', 'provider'] as const) test(`${source} cancellation remains connected after SSE headers`, async () => {
  const scope = new AbortController(), provider = new AbortController();
  const scopeListeners = countAbortListeners(scope.signal), providerListeners = countAbortListeners(provider.signal);
  let requestSignal: AbortSignal | null | undefined;
  const transport = { origin: 'https://fixture.invalid', async request(_path, init) { requestSignal = init?.signal; return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }); }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  await scopeFetcher(transport, scope.signal, () => {}, () => {})('https://fixture.invalid/api/chat/sync', { signal: provider.signal });
  assert.equal(scopeListeners(), 1); assert.equal(providerListeners(), 1); assert.equal(requestSignal?.aborted, false);
  (source === 'scope' ? scope : provider).abort();
  assert.equal(requestSignal?.aborted, true); assert.equal(scopeListeners(), 0); assert.equal(providerListeners(), 0);
});

test('actual S2 Effect stream finalizer releases the scope listener after GET ends', async () => {
  const scope = new AbortController(), listeners = countAbortListeners(scope.signal);
  const encoder = new TextEncoder();
  const transport = { origin: 'https://fixture.invalid', async request(_path, init) {
    if (init?.method === 'HEAD') return new Response(new ReadableStream()); // Expo's HEAD body getter is non-null.
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode('event: message\ndata: [DONE]\n\n')); controller.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
  }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const backend = makeCflSyncBackend({ endpoint: 'https://fixture.invalid/api/chat/sync', ping: { enabled: false } }, scopeFetcher(transport, scope.signal, () => {}, () => {}));
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sync = yield* backend({ storeId: 'fixture', clientId: 'fixture', payload: undefined });
    yield* sync.connect; assert.equal(listeners(), 0);
    yield* Stream.runCollect(sync.pull(Option.none()));
    assert.equal(listeners(), 0);
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(KeyValueStore.layerMemory))));
});

test('actual S2 Effect stream failures and retries release each request listener', async () => {
  const scope = new AbortController(), listeners = countAbortListeners(scope.signal);
  let reads = 0;
  const transport = { origin: 'https://fixture.invalid', async request(_path, init) {
    if (init?.method === 'HEAD') return new Response(null);
    reads++; return new Response(new ReadableStream({ start(controller) { controller.error(Error('fixture stream failed')); } }), { headers: { 'content-type': 'text/event-stream' } });
  }, async read() { throw Error('unused'); } } satisfies ApiTransport;
  const backend = makeCflSyncBackend({ endpoint: 'https://fixture.invalid/api/chat/sync', ping: { enabled: false } }, scopeFetcher(transport, scope.signal, () => {}, () => {}));
  await assert.rejects(Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sync = yield* backend({ storeId: 'fixture', clientId: 'fixture', payload: undefined });
    yield* Stream.runCollect(sync.pull(Option.none()));
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(KeyValueStore.layerMemory)))));
  assert.equal(reads, 3); assert.equal(scope.signal.aborted, false); assert.equal(listeners(), 0);
});
