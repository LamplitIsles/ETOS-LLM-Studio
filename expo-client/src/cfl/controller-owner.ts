type Controller<Snapshot> = {
  subscribe(listener: (snapshot: Snapshot) => void): () => void;
  start(): Promise<void>;
  stop(): void;
};

/** Owned by one mounted AppContent; an immediate effect reattach retains its controller. */
export class ControllerOwner<Snapshot> {
  private held: { controller: Controller<Snapshot>; revision: number } | null = null;

  attach(controller: Controller<Snapshot>, update: (snapshot: Snapshot) => void, failed: () => void) {
    if (this.held && this.held.controller !== controller) {
      this.held.controller.stop(); this.held = null;
    }
    const first = !this.held;
    const held = this.held ??= { controller, revision: 0 };
    ++held.revision;
    const unsubscribe = controller.subscribe(update);
    if (first) void controller.start().catch(() => { if (this.held === held) failed(); });
    return () => {
      unsubscribe();
      const revision = ++held.revision;
      queueMicrotask(() => {
        if (this.held === held && held.revision === revision) { this.held = null; controller.stop(); }
      });
    };
  }
}
