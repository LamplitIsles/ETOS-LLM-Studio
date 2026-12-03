/** Do not close LiveStore's scope while its adapter is still acquiring databases. */
export async function openAfterBoot<T extends { shutdownPromise(): Promise<void> }>(
  signal: AbortSignal,
  create: (closeSignal: AbortSignal) => Promise<T>,
  waitForRelease: () => Promise<void>,
) {
  if (signal.aborted) throw new Error('session_changed');
  const close = new AbortController();
  let store: T;
  try { store = await create(close.signal); }
  // The create promise has settled, so the adapter cannot register a new
  // finalizer after this point; an unregistered barrier means no adapter acquisition.
  catch (error) { close.abort(); await waitForRelease(); throw error; }
  const shutdown = async () => { try { await store.shutdownPromise(); } finally { await waitForRelease(); } };
  if (signal.aborted) { await shutdown(); throw new Error('session_changed'); }
  return { store, shutdown };
}
