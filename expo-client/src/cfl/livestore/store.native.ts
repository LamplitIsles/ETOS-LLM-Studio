import { makePersistedAdapter } from '@livestore/adapter-expo';
import { createStorePromise } from '@livestore/livestore';
import { unstable_batchedUpdates } from 'react-native';
import { makeCflSyncBackend } from '../livestore-sync';
import type { ApiTransport } from '../transport';
import { chatSchema } from './chat-events';
import type { SyncScope } from './recent';
import { timelineStore } from './store-query';
import { withCloseBarrier } from './close-barrier';
import { openAfterBoot } from './boot';
import { scopeFetcher } from './sync-fetch';

export async function openTimelineStore(scope: SyncScope, originKey: string, transport: ApiTransport, signal: AbortSignal, scopeRejected: () => void, reauthorize: () => void, sync: boolean) {
  const endpoint = new URL('/api/chat/sync', transport.origin).toString();
  const fetcher = scopeFetcher(transport, signal, scopeRejected, reauthorize);
  const barrier = withCloseBarrier(makePersistedAdapter({ storage: { subDirectory: `cfl-${originKey}` }, ...(sync ? { sync: { backend: makeCflSyncBackend({ endpoint }, fetcher) } } : {}) }));
  const { store, shutdown } = await openAfterBoot(signal, closeSignal => createStorePromise({
    storeId: scope.storeId, schema: chatSchema, disableDevtools: true, signal: closeSignal,
    batchUpdates: (run) => unstable_batchedUpdates(run, undefined),
    adapter: barrier.adapter,
  }), barrier.wait);
  const timeline = timelineStore(store, scope);
  return { ...timeline, close: shutdown };
}
