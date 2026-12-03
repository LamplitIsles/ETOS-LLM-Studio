import { isReplySource } from '../../vendor/contracts/src/reply-ranges';
import { storedChatMessage, type StoredChatRow } from '../cfl/livestore/timeline';
import type { TimelineRow } from './timelineRows';

export function storedTimelineRow(row: StoredChatRow): TimelineRow {
  const message = storedChatMessage(row);
  let key = row.messageId;
  if (row.segmentIndex >= 0) key = JSON.stringify(['reply', row.sessionId, row.messageId, row.segmentIndex]);
  else if (row.role === 'user' && row.operationId) key = JSON.stringify(['user', row.sessionId, row.operationId]);
  else if (isReplySource(message) && (message.images?.length || message.files?.length)) {
    key = JSON.stringify(['media', row.sessionId, row.messageId]);
  }
  return {
    _id: key, text: row.text, createdAt: row.createdAt,
    user: { _id: row.role === 'user' ? 'me' : 'partner' },
    ...(row.segmentIndex <= 0 ? { original: message } : {}),
    ...(row.role === 'user' && row.operationId ? { operationId: row.operationId } : {}),
  };
}
