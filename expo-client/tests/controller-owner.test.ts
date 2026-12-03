import assert from 'node:assert/strict';
import test from 'node:test';
import { ControllerOwner } from '../src/cfl/controller-owner';

const tick = () => new Promise<void>(resolve => queueMicrotask(resolve));
function fixture() {
  let starts = 0, stops = 0, listeners = 0;
  const controller = { subscribe(update: (value: string) => void) { listeners++; update('snapshot'); return () => { listeners--; }; }, async start() { starts++; }, stop() { stops++; } };
  return { controller, counts: () => ({ starts, stops, listeners }) };
}
test('same mounted owner reattaches without restarting and unmount stops', async () => {
  const f = fixture(), owner = new ControllerOwner<string>(), snapshots: string[] = [];
  const attach = () => owner.attach(f.controller, value => snapshots.push(value), () => { throw Error('unexpected'); });
  const release = attach(); release(); const releaseAgain = attach(); await tick();
  assert.deepEqual(f.counts(), { starts: 1, stops: 0, listeners: 1 }); assert.deepEqual(snapshots, ['snapshot', 'snapshot']);
  releaseAgain(); await tick(); assert.deepEqual(f.counts(), { starts: 1, stops: 1, listeners: 0 });
});
test('replacement stops old controller before starting new and stale cleanup cannot stop it', async () => {
  const old = fixture(), next = fixture(), owner = new ControllerOwner<string>();
  const releaseOld = owner.attach(old.controller, () => {}, () => {}); releaseOld();
  const releaseNext = owner.attach(next.controller, () => {}, () => {});
  assert.equal(old.counts().stops, 1); assert.equal(next.counts().starts, 1);
  await tick(); assert.equal(next.counts().stops, 0); releaseNext(); await tick(); assert.equal(next.counts().stops, 1);
});
