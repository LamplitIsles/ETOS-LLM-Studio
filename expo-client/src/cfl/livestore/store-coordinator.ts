import type { TimelineStore } from './source';

/** One live adapter per physical database path, including while its scope is closing. */
export class StoreCoordinator {
  private tails = new Map<string, Promise<void>>();

  async open(key: string, signal: AbortSignal, create: () => Promise<TimelineStore>): Promise<TimelineStore> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    let opened = false;
    try {
      await previous;
      if (signal.aborted) throw new Error('session_changed');
      const store = await create(); opened = true;
      if (signal.aborted) { await store.close(); release(); throw new Error('session_changed'); }
      let closing: Promise<void> | undefined;
      return { ...store, close: () => closing ??= store.close().then(() => { release(); }) };
    } catch (error) {
      if (!opened) release();
      throw error;
    }
  }
}
