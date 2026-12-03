import { MessageSchema, validate } from '../../../vendor/contracts/src/index';

export type StoredChatRow = {
  sessionId: string;
  messageId: string;
  orderKey: string;
  segmentIndex: number;
  createdAt: number;
  turnId: string | null;
  operationId: string | null;
  role: 'user' | 'agent' | 'notice';
  text: string;
  renderJson: string;
};

export type LocalTimeline = { sessionId: string; scope: { generation: string; storeId: string } | null; rows: readonly StoredChatRow[]; hasOlder: boolean };

export function storedChatMessage(row: StoredChatRow) {
  const render = JSON.parse(row.renderJson);
  if (!render || typeof render !== 'object' || Array.isArray(render) ||
    Object.keys(render).some(key => !['source', 'images', 'files', 'voice', 'ui', 'imageState'].includes(key))) throw new Error('invalid_recent');
  return validate(MessageSchema, {
    ...render,
    id: row.messageId, role: row.role, text: row.text, createdAt: row.createdAt,
    turnId: row.turnId, operationId: row.operationId,
    ...(row.segmentIndex >= 0 ? { ends: [row.text.length] } : {}),
  });
}
