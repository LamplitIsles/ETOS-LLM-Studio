import assert from 'node:assert/strict';
import test from 'node:test';
import type { Store } from '@livestore/livestore';
import { chatSchema } from '../src/cfl/livestore/chat-events';
import { timelineStore } from '../src/cfl/livestore/store-query';

test('a failed later operation subscription releases the earlier chunks', () => {
  let subscriptions = 0, released = 0;
  const store = { subscribe() { if (++subscriptions === 2) throw Error('subscribe failed'); return () => { released++; }; } } as unknown as Store<typeof chatSchema>;
  const timeline = timelineStore(store, { sessionId: 's', generation: 'g', storeId: 'fixture' });
  assert.throws(() => timeline.watchOperations(Array.from({ length: 201 }, (_, i) => `op${i}`), () => {}), /subscribe failed/);
  assert.equal(subscriptions, 2); assert.equal(released, 1);
});
