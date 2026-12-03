import type { ApiTransport } from '../transport';

/** Cancel transport work immediately, independently of the adapter's boot scope. */
export function scopeFetcher(transport: ApiTransport, signal: AbortSignal, scopeRejected: () => void, reauthorize: () => void): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (url.origin !== transport.origin || url.pathname !== '/api/chat/sync' || !['GET', 'HEAD'].includes((init?.method ?? 'GET').toUpperCase())) throw new Error('invalid_sync_request');
    if (signal.aborted) throw new Error('session_changed');
    const upstream = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    if (upstream?.aborted) throw new Error('session_changed');
    const combined = new AbortController(), requestSignal = combined.signal;
    const distinctUpstream = upstream && upstream !== signal ? upstream : undefined;
    let listening = true;
    const cleanup = () => { if (listening) { listening = false; signal.removeEventListener('abort', abortScope); distinctUpstream?.removeEventListener('abort', abortUpstream); } };
    const abortScope = () => { cleanup(); combined.abort(signal.reason); };
    const abortUpstream = () => { cleanup(); combined.abort(distinctUpstream?.reason); };
    signal.addEventListener('abort', abortScope); distinctUpstream?.addEventListener('abort', abortUpstream);
    try {
      const response = await transport.request(`${url.pathname}${url.search}`, { ...init, signal: requestSignal });
      if (requestSignal.aborted) { await response.body?.cancel().catch(() => {}); throw new Error('session_changed'); }
      if (response.status === 401 || response.status === 403) scopeRejected();
      // Expo exposes a body stream even for HEAD. S2 consumes GET as an Effect
      // stream, whose finalizer aborts the provider signal when it ends.
      if ((init?.method ?? 'GET').toUpperCase() === 'HEAD' || !response.body) cleanup();
      return response;
    } catch (error) {
      cleanup();
      if (!requestSignal.aborted && (error as { code?: string })?.code === 'refresh_pending') reauthorize();
      throw error;
    }
  };
}
