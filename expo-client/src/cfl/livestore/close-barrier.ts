import type { makePersistedAdapter } from '@livestore/adapter-expo';
import { Effect } from '@livestore/utils/effect';

type Adapter = ReturnType<typeof makePersistedAdapter>;

/** Registered before the adapter's acquisitions, so this finalizer runs after their release. */
export function withCloseBarrier(inner: Adapter) {
  let registered = false;
  let resolve!: () => void;
  const closed = new Promise<void>(done => { resolve = done; });
  const adapter: Adapter = args => Effect.gen(function* () {
    yield* Effect.uninterruptible(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(resolve));
      registered = true;
    }));
    return yield* inner(args);
  });
  return { adapter, wait: () => registered ? closed : Promise.resolve() };
}
