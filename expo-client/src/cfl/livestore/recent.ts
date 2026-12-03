import { readBoundedBody, type ApiTransport } from '../transport';
import { storedChatMessage, type StoredChatRow } from './timeline';

export type SyncScope = { sessionId: string; generation: string; storeId: string };
export type SyncRow = StoredChatRow & { id: string };
export type Recent = SyncScope & { rows: SyncRow[]; truncated: boolean };
export type Hash = (value: string) => Promise<string>;

function binaryOrder(a: string, b: string): number {
  const encoder = new TextEncoder(), left = encoder.encode(a), right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

export async function validScope(value: SyncScope, hash: Hash): Promise<boolean> {
  return typeof value.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 1024 &&
    typeof value.generation === 'string' && value.generation.length > 0 && value.generation.length <= 1024 &&
    value.storeId === `cfl-${await hash(JSON.stringify(['cfl-chat-v1', value.sessionId, value.generation]))}`;
}

export function validateRow(item: SyncRow, sessionId: string): SyncRow {
  if (!item || item.sessionId !== sessionId || typeof item.messageId !== 'string' || !item.messageId || typeof item.orderKey !== 'string' || !item.orderKey || !Number.isSafeInteger(item.segmentIndex) || item.segmentIndex < -1 || !Number.isFinite(item.createdAt) ||
    (item.turnId !== null && (typeof item.turnId !== 'string' || !item.turnId)) || (item.operationId !== null && (typeof item.operationId !== 'string' || !item.operationId)) ||
    !['user', 'agent', 'notice'].includes(item.role) || typeof item.text !== 'string' || typeof item.renderJson !== 'string' ||
    item.id !== JSON.stringify([item.sessionId, item.messageId, item.segmentIndex]) || (item.segmentIndex >= 0 && item.role !== 'agent') || new TextEncoder().encode(JSON.stringify(item)).byteLength > 2 * 1024 * 1024) throw new Error('invalid_recent');
  storedChatMessage(item);
  return { id: item.id, sessionId: item.sessionId, messageId: item.messageId, orderKey: item.orderKey,
    segmentIndex: item.segmentIndex, createdAt: item.createdAt, turnId: item.turnId, operationId: item.operationId,
    role: item.role, text: item.text, renderJson: item.renderJson };
}

/** Validate the server's materialized rows before handing them to the existing UI. */
export async function readRecent(transport: ApiTransport, hash: Hash, signal: AbortSignal): Promise<Recent> {
  const response = await transport.request('/api/chat/sync/recent', { method: 'GET', signal });
  if (response.status === 401 || response.status === 403) throw new Error('access_denied');
  if (!response.ok || response.redirected) throw new Error('unavailable');
  const bytes = await readBoundedBody(response, 2 * 1024 * 1024 + 256 * 1024, () => !signal.aborted, 'invalid_recent');
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (!value || value.version !== 1 || !Array.isArray(value.rows) || value.rows.length > 30 || typeof value.truncated !== 'boolean' || !await validScope(value, hash)) throw new Error('invalid_recent');
  let previous: SyncRow | undefined;
  const rows: SyncRow[] = [];
  for (const item of value.rows) {
    const row = validateRow(item, value.sessionId);
    if (previous && (binaryOrder(previous.orderKey, row.orderKey) > 0 || (previous.orderKey === row.orderKey && previous.segmentIndex >= row.segmentIndex))) throw new Error('invalid_recent');
    rows.push(row); previous = row;
  }
  return { sessionId: value.sessionId, generation: value.generation, storeId: value.storeId, rows, truncated: value.truncated };
}
