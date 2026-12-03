import { makeSyncBackend, type SyncS2Options } from '@livestore/sync-s2';
import { Effect, FetchHttpClient, Stream } from '@livestore/utils/effect';

/** Use the caller's authenticated, streaming transport only for this backend. */
export function makeCflSyncBackend(options: SyncS2Options, fetcher: typeof fetch) {
  const makeBackend = makeSyncBackend(options);
  return (args: Parameters<typeof makeBackend>[0]) => makeBackend(args).pipe(
    Effect.map((backend) => ({
      ...backend,
      connect: backend.connect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher)),
      ping: backend.ping.pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher)),
      pull: (...pullArgs: Parameters<typeof backend.pull>) => backend.pull(...pullArgs).pipe(Stream.provideService(FetchHttpClient.Fetch, fetcher)),
      push: (...pushArgs: Parameters<typeof backend.push>) => backend.push(...pushArgs).pipe(Effect.provideService(FetchHttpClient.Fetch, fetcher)),
    })),
    Effect.provideService(FetchHttpClient.Fetch, fetcher),
  );
}
