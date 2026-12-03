import assert from 'node:assert/strict';
import test from 'node:test';
import { Effect } from '@livestore/utils/effect';
import { withCloseBarrier } from '../src/cfl/livestore/close-barrier';

test('close barrier resolves after the adapter scope releases its resources', async () => {
  let release!: () => void, releasing!: () => void;
  const started = new Promise<void>(r => { releasing = r; });
  const hold = new Promise<void>(r => { release = r; });
  const events: string[] = [];
  const inner = (() => Effect.acquireRelease(Effect.succeed({}), () => Effect.promise(async () => {
    events.push('release-start'); releasing(); await hold; events.push('release-end');
  }))) as never;
  const barrier = withCloseBarrier(inner);
  const scope = Effect.runPromise(Effect.scoped(barrier.adapter({} as never)));
  await started;
  let finished = false;
  const waiting = barrier.wait().then(() => { finished = true; events.push('barrier'); });
  await Promise.resolve(); assert.equal(finished, false);
  release(); await scope; await waiting;
  assert.deepEqual(events, ['release-start', 'release-end', 'barrier']);
});
