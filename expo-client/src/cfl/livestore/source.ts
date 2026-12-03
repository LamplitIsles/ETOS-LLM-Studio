import type { LocalTimeline } from './timeline';
import type { Recent, SyncRow, SyncScope } from './recent';

export type SavedScope = SyncScope & { ready: boolean };
export interface TimelineStore {
  hasOperation(operationId: string): boolean;
  watch(limit: number, update: (rows: readonly SyncRow[]) => void): () => void;
  watchOperations(operations: readonly string[], confirmed: (ids: readonly string[]) => void): () => void;
  contains(rows: readonly SyncRow[]): boolean;
  close(): Promise<void>;
}
export interface TimelineDependencies {
  load(): Promise<SavedScope | null>;
  save(scope: SavedScope): Promise<void>;
  clear(): Promise<void>;
  recent(signal: AbortSignal): Promise<Recent>;
  open(scope: SyncScope, signal: AbortSignal, scopeRejected: () => void, reauthorize: () => void, sync: boolean): Promise<TimelineStore>;
  denied(): Promise<void>;
}
const PAGE = 30;
const sameScope = (a: SyncScope | null, b: SyncScope) => !!a && a.sessionId === b.sessionId && a.generation === b.generation && a.storeId === b.storeId;

/** Owns one scope, its store and subscriptions. Old asynchronous results cannot publish. */
export class TimelineSource {
  private running = false;
  private authPaused = false;
  private revision = 0;
  private request = 0;
  private session: string | null = null;
  private scope: SavedScope | null = null;
  private store: TimelineStore | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeOperations: (() => void) | null = null;
  private pendingRevision = 0;
  private pendingSession: string | null = null;
  private pendingOperations: string[] = [];
  private pendingWatchQueued = false;
  private preview: Recent | null = null;
  private limit = PAGE;
  private abort = new AbortController();
  private refreshAbort: AbortController | null = null;
  private refreshing: Promise<void> | null = null;
  private nextRejectedRefresh = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private closed: Promise<void> = Promise.resolve();
  private emit: (timeline: LocalTimeline | undefined, durable: boolean) => void = () => {};
  private onDenied: () => void = () => {};
  private onReauthorize: () => void = () => {};
  private onConfirmed: (sessionId: string, ids: readonly string[]) => void = () => {};
  constructor(private readonly d: TimelineDependencies) {}
  start(emit: (timeline: LocalTimeline | undefined, durable: boolean) => void, onDenied: () => void, onReauthorize: () => void = () => {}, onConfirmed: (sessionId: string, ids: readonly string[]) => void = () => {}) {
    this.stop(); this.running = true; this.authPaused = false; this.abort = new AbortController(); this.emit = emit; this.onDenied = onDenied; this.onReauthorize = onReauthorize;
    this.onConfirmed = onConfirmed; this.loadScope();
    void this.refresh().catch(() => {});
  }
  private loadScope() {
    const generation = this.revision;
    void this.d.load().then(scope => {
      if (scope && this.running && this.revision === generation && !this.scope && (!this.session || scope.sessionId === this.session)) this.switchScope(scope, null);
    }).catch(() => {});
  }
  private queue(action: () => Promise<void>) { const task = this.writes.then(action); this.writes = task.catch(() => {}); return task; }
  private persist(scope: SavedScope, revision: number) {
    void this.queue(async () => { if (this.running && this.revision === revision && sameScope(this.scope, scope)) await this.d.save(scope); }).catch(() => {});
  }
  private closeStore() {
    this.unsubscribe?.(); this.unsubscribe = null;
    ++this.pendingRevision; this.unsubscribeOperations?.(); this.unsubscribeOperations = null;
    const old = this.store; this.store = null;
    if (old) this.closed = this.closed.then(() => old.close()).catch(() => {});
  }
  private switchScope(scope: SavedScope, preview: Recent | null) {
    const revision = ++this.revision;
    this.abort.abort(); this.abort = new AbortController();
    this.nextRejectedRefresh = 0;
    if (this.openTimer) clearTimeout(this.openTimer); this.openTimer = null;
    this.closeStore(); this.scope = scope; this.preview = preview; this.limit = PAGE;
    const identity = { generation: scope.generation, storeId: scope.storeId };
    this.emit(preview ? { sessionId: scope.sessionId, scope: identity, rows: preview.rows, hasOlder: preview.truncated } : { sessionId: scope.sessionId, scope: identity, rows: [], hasOlder: true }, false);
    this.persist(scope, revision);
    this.open(scope, revision);
  }
  private open(scope: SavedScope, revision: number) {
    const signal = this.abort.signal;
    const task = this.closed.then(async () => {
      if (!this.running || this.revision !== revision || signal.aborted) return null;
      const store = await this.d.open(scope, signal, () => {
        if (!this.running || this.authPaused || this.revision !== revision || !sameScope(this.scope, scope) || this.refreshing || Date.now() < this.nextRejectedRefresh) return;
        this.nextRejectedRefresh = Date.now() + 2000;
        void this.refresh().catch(() => {});
      }, () => { if (this.running && this.revision === revision) this.pauseForReauth(); }, !this.authPaused);
      if (!store) return;
      if (!this.running || this.revision !== revision) { await store.close(); return; }
      this.store = store;
      try { this.watch(revision); this.watchPending(revision); }
      catch (error) { this.unsubscribe?.(); this.unsubscribe = null; this.unsubscribeOperations?.(); this.unsubscribeOperations = null; this.store = null; await store.close(); throw error; }
    });
    this.closed = task.then(() => {}, () => {});
    void task.catch(() => {
      if (this.running && this.revision === revision && !this.openTimer) this.openTimer = setTimeout(() => { this.openTimer = null; this.open(scope, revision); }, 5000);
    });
  }
  private watch(revision: number) {
    this.unsubscribe?.(); this.unsubscribe = null;
    const store = this.store, scope = this.scope;
    if (!store || !scope) return;
    const limit = this.limit;
    this.unsubscribe = store.watch(limit, rows => {
      if (!this.running || revision !== this.revision || store !== this.store) return;
      if (this.preview) {
        if (!store.contains(this.preview.rows)) return;
        this.preview = null;
        this.scope = { ...scope, ready: true };
        this.persist(this.scope, revision);
      }
      const page = rows.slice(0, limit).reverse();
      this.emit({ sessionId: scope.sessionId, scope: { generation: scope.generation, storeId: scope.storeId }, rows: page, hasOlder: rows.length > limit || !this.scope?.ready }, true);
    });
  }
  private watchPending(revision: number) {
    this.unsubscribeOperations?.(); this.unsubscribeOperations = null;
    const store = this.store, scope = this.scope, pendingRevision = this.pendingRevision;
    if (!store || !scope || this.pendingSession !== scope.sessionId || !this.pendingOperations.length) return;
    this.unsubscribeOperations = store.watchOperations(this.pendingOperations, ids => {
      if (this.running && revision === this.revision && pendingRevision === this.pendingRevision && store === this.store && ids.length) this.onConfirmed(scope.sessionId, ids);
    });
  }
  setPending(sessionId: string | null, ids: readonly string[]) {
    const operations = [...new Set(ids)].sort();
    if (this.pendingSession === sessionId && operations.length === this.pendingOperations.length && operations.every((id, i) => id === this.pendingOperations[i])) return;
    this.pendingSession = sessionId; this.pendingOperations = operations; ++this.pendingRevision;
    if (this.pendingWatchQueued) return;
    this.pendingWatchQueued = true;
    queueMicrotask(() => {
      this.pendingWatchQueued = false;
      if (!this.running || !this.store || !this.scope) return;
      const scope = this.scope, revision = this.revision;
      try { this.watchPending(revision); }
      catch { this.closeStore(); this.open(scope, revision); }
    });
  }
  hasOperation(sessionId: string, operationId: string) {
    try { return this.running && this.scope?.sessionId === sessionId && !!this.store && this.store.hasOperation(operationId); }
    catch { return false; }
  }
  refresh(): Promise<void> {
    if (!this.running || this.authPaused) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const task = this.discover();
    this.refreshing = task;
    const done = () => { if (this.refreshing === task) this.refreshing = null; };
    void task.then(done, done);
    return task;
  }
  private async discover() {
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    const abort = new AbortController(); this.refreshAbort = abort; const request = ++this.request;
    try {
      const recent = await this.d.recent(abort.signal);
      if (!this.running || abort.signal.aborted || request !== this.request) return;
      if (this.session && this.session !== recent.sessionId) { this.schedule(5000); return; }
      if (!sameScope(this.scope, recent)) this.switchScope({ sessionId: recent.sessionId, generation: recent.generation, storeId: recent.storeId, ready: false }, recent);
      else if (!this.scope?.ready) { this.preview = recent; this.emit({ sessionId: recent.sessionId, scope: { generation: recent.generation, storeId: recent.storeId }, rows: recent.rows, hasOlder: recent.truncated }, false); if (this.store) this.watch(this.revision); }
      this.schedule(15000);
    } catch (error) {
      if (!this.running || abort.signal.aborted || request !== this.request) return;
      if (error instanceof Error && (error.message === 'access_denied' || (error as { code?: string }).code === 'authorization_required')) {
        await this.revoke(); return;
      }
      if ((error as { code?: string })?.code === 'refresh_pending') { this.pauseForReauth(); return; }
      this.schedule(5000);
    }
  }
  private schedule(delay: number) {
    if (this.running && !this.timer) this.timer = setTimeout(() => { this.timer = null; void this.refresh().catch(() => {}); }, delay);
  }
  sessionChanged(sessionId: string) {
    if (!this.running) return;
    this.session = sessionId;
    this.refreshAbort?.abort(); this.refreshAbort = null; this.refreshing = null; ++this.request;
    if (this.scope && this.scope.sessionId !== sessionId) {
      ++this.revision; this.abort.abort(); this.abort = new AbortController();
      if (this.openTimer) clearTimeout(this.openTimer); this.openTimer = null;
      this.closeStore(); this.scope = null; this.preview = null;
      this.emit({ sessionId, scope: null, rows: [], hasOlder: true }, false);
    } else if (!this.scope) this.emit({ sessionId, scope: null, rows: [], hasOlder: true }, false);
    void this.refresh().catch(() => {});
  }
  async loadOlder() { if (this.store && !this.preview) { this.limit += PAGE; this.watch(this.revision); } }
  pauseForReauth() {
    if (!this.running || this.authPaused) return;
    this.authPaused = true; ++this.request; this.refreshAbort?.abort(); this.refreshAbort = null; this.refreshing = null;
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    if (this.openTimer) clearTimeout(this.openTimer); this.openTimer = null;
    this.abort.abort(); this.abort = new AbortController();
    const scope = this.scope, revision = ++this.revision;
    this.closeStore();
    if (scope) this.open(scope, revision); else this.loadScope();
    this.onReauthorize();
  }
  async revoke() {
    if (!this.running) return;
    this.stop(); this.onDenied();
    try { await this.queue(() => this.d.clear()); } finally { await this.d.denied(); }
  }
  async forget() { this.stop(); await this.queue(() => this.d.clear()); }
  stop() {
    this.running = false; ++this.revision; ++this.request; this.abort.abort(); this.refreshAbort?.abort(); this.refreshAbort = null;
    this.refreshing = null;
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    if (this.openTimer) clearTimeout(this.openTimer); this.openTimer = null;
    this.closeStore(); this.scope = null; this.preview = null; this.session = null;
  }
}
