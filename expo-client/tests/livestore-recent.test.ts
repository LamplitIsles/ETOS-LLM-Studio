import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readRecent } from '../src/cfl/livestore/recent';
import type { ApiTransport } from '../src/cfl/transport';

const hash = async (s: string) => createHash('sha256').update(s).digest('hex');
async function body() {
  const sessionId = 's', generation = 'g';
  return { version: 1, sessionId, generation, storeId: `cfl-${await hash(JSON.stringify(['cfl-chat-v1', sessionId, generation]))}`, truncated: false,
    rows: [{ id: JSON.stringify([sessionId, 'm', -1]), sessionId, messageId: 'm', orderKey: '0001', segmentIndex: -1, createdAt: 1, turnId: null, operationId: null, role: 'user', text: 'hello', renderJson: '{}' }] };
}
function transport(payload: unknown, status = 200): ApiTransport {
  return { origin: 'https://fixture.invalid', async request(path, init) { assert.equal(path, '/api/chat/sync/recent'); assert.equal(init?.method, 'GET'); return new Response(JSON.stringify(payload), { status }); }, async read() { throw Error('unused'); } };
}
test('recent validates the frozen scope, identity and business render fields', async () => {
  const value = await body();
  assert.deepEqual(await readRecent(transport(value), hash, new AbortController().signal), { sessionId: value.sessionId, generation: value.generation, storeId: value.storeId, rows: value.rows, truncated: false });
  await assert.rejects(readRecent(transport({ ...value, storeId: 'cfl-wrong' }), hash, new AbortController().signal), /invalid_recent/);
  await assert.rejects(readRecent(transport({ ...value, rows: [{ ...value.rows[0], id: 'wrong' }] }), hash, new AbortController().signal), /invalid_recent/);
  await assert.rejects(readRecent(transport({ ...value, rows: [{ ...value.rows[0], renderJson: '{"files":[{"name":"invalid"}]}' }] }), hash, new AbortController().signal));
  await assert.rejects(readRecent(transport(value, 503), hash, new AbortController().signal), /unavailable/);
  await assert.rejects(readRecent(transport(value, 403), hash, new AbortController().signal), /access_denied/);
});
