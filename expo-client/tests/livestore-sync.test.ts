import assert from 'node:assert/strict';
import test from 'node:test';
import { Effect, FetchHttpClient, KeyValueStore, Option, Stream } from '@livestore/utils/effect';
import { makeCflSyncBackend } from '../src/cfl/livestore-sync';

test('S2 backend uses the supplied transport for ping and streaming pulls', async () => {
  const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer fixture');
    calls.push({ url: String(input), method: init?.method ?? 'GET', authorization: headers.get('Authorization') });
    if (init?.method === 'HEAD') return new Response(null, { status: 200 });
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: message\nda'));
        controller.enqueue(encoder.encode('ta: [DONE]\n\n'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const backend = makeCflSyncBackend({ endpoint: 'https://fixture.invalid/api/sync', ping: { enabled: false } }, fetcher);
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sync = yield* backend({ storeId: 'fixture', clientId: 'fixture', payload: undefined });
    yield* sync.connect;
    yield* Stream.runCollect(sync.pull(Option.none()));
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(KeyValueStore.layerMemory))));
  assert.deepEqual(calls.map(({ method, authorization }) => ({ method, authorization })), [
    { method: 'HEAD', authorization: 'Bearer fixture' },
    { method: 'GET', authorization: 'Bearer fixture' },
  ]);
  assert.ok(calls[1].url.startsWith('https://fixture.invalid/api/sync?args='));
});
