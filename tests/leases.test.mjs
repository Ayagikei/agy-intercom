import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixture, uuid } from './helpers.mjs';
import { registerFromHook } from '../lib/service.mjs';
import { claimResource, releaseResource, leasesView } from '../lib/service.mjs';
import { listLeases, tryAcquireLease } from '../lib/store.mjs';

async function setup(t) {
  const fx = await createFixture(t, { conversations: [] });
  const a = uuid(1);
  const b = uuid(2);
  await registerFromHook(fx.dataDir, { conversationId: a, cwd: '/w/proj-a', modelName: 'test' }, { env: fx.env });
  await registerFromHook(fx.dataDir, { conversationId: b, cwd: '/w/proj-a' }, { env: fx.env });
  return { fx, a, b };
}

test('claim grants one holder and reports the holder to the other session', async (t) => {
  const { fx, a, b } = await setup(t);
  const first = await claimResource(fx.dataDir, { fromSessionId: a, resource: 'build:proj-a', purpose: 'compile', env: fx.env });
  assert.equal(first.granted, true);
  assert.equal(first.renewed, false);
  assert.equal(first.resource, 'build:proj-a');

  const second = await claimResource(fx.dataDir, { fromSessionId: b, resource: 'build:proj-a', env: fx.env });
  assert.equal(second.granted, false);
  assert.equal(second.holder.ref, a.slice(0, 8));
  assert.equal(second.holder.purpose, 'compile');
  assert.ok(second.retry_after_sec > 0);

  const view = await leasesView(fx.dataDir, { env: fx.env });
  assert.equal(view.leases.length, 1);
  assert.equal(view.leases[0].resource, 'build:proj-a');
  assert.equal(view.leases[0].holder.ref, a.slice(0, 8));
});

test('same session re-claim renews the lease without changing acquiredAt', async (t) => {
  const { fx, a } = await setup(t);
  const first = await claimResource(fx.dataDir, { fromSessionId: a, resource: 'verify:proj-a', ttlSec: 60, env: fx.env });
  const acquiredAt = first.expiresAt;
  await new Promise((r) => setTimeout(r, 5));
  const second = await claimResource(fx.dataDir, { fromSessionId: a, resource: 'verify:proj-a', ttlSec: 120, env: fx.env });
  assert.equal(second.granted, true);
  assert.equal(second.renewed, true);
  assert.ok(Date.parse(second.expiresAt) >= Date.parse(acquiredAt));
  const stored = listLeases(fx.dataDir);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].ttlSec, 120);
});

test('another session cannot release a lease; holder can release all', async (t) => {
  const { fx, a, b } = await setup(t);
  await claimResource(fx.dataDir, { fromSessionId: a, resource: 'emulator:emulator-5554', env: fx.env });
  const denied = await releaseResource(fx.dataDir, { fromSessionId: b, resource: 'emulator:emulator-5554', env: fx.env });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'held_by_other');

  const got = await claimResource(fx.dataDir, { fromSessionId: b, resource: 'emulator:emulator-5554', env: fx.env });
  assert.equal(got.granted, false);

  const released = await releaseResource(fx.dataDir, { fromSessionId: a, env: fx.env });
  assert.deepEqual(released.released, ['emulator:emulator-5554']);
  const after = await claimResource(fx.dataDir, { fromSessionId: b, resource: 'emulator:emulator-5554', env: fx.env });
  assert.equal(after.granted, true);
});

test('leases auto-expire so a crashed session does not block forever', async (t) => {
  const { fx, a, b } = await setup(t);
  const t0 = 1_000_000_000_000;
  const lease = tryAcquireLease(fx.dataDir, { resource: 'build:proj-a', sessionId: a, ttlSec: 60, now: t0 });
  assert.equal(lease.granted, true);
  const blocked = tryAcquireLease(fx.dataDir, { resource: 'build:proj-a', sessionId: b, ttlSec: 60, now: t0 + 59_000 });
  assert.equal(blocked.granted, false);
  const afterExpiry = tryAcquireLease(fx.dataDir, { resource: 'build:proj-a', sessionId: b, ttlSec: 60, now: t0 + 61_000 });
  assert.equal(afterExpiry.granted, true);
  assert.equal(afterExpiry.lease.sessionId, b);
});

test('wait_sec waits for the holder to release and then grants', async (t) => {
  const { fx, a, b } = await setup(t);
  await claimResource(fx.dataDir, { fromSessionId: a, resource: 'verify:proj-a', env: fx.env });
  setTimeout(() => {
    releaseResource(fx.dataDir, { fromSessionId: a, resource: 'verify:proj-a', env: fx.env });
  }, 150);
  const started = Date.now();
  const waited = await claimResource(fx.dataDir, { fromSessionId: b, resource: 'verify:proj-a', waitSec: 2, env: fx.env });
  const elapsed = Date.now() - started;
  assert.equal(waited.granted, true);
  assert.ok(elapsed >= 100, `expected to wait, elapsed=${elapsed}`);
});

test('wait_sec returns denied after timeout', async (t) => {
  const { fx, a, b } = await setup(t);
  await claimResource(fx.dataDir, { fromSessionId: a, resource: 'verify:proj-a', ttlSec: 120, env: fx.env });
  const started = Date.now();
  const result = await claimResource(fx.dataDir, { fromSessionId: b, resource: 'verify:proj-a', waitSec: 0.4, env: fx.env });
  const elapsed = Date.now() - started;
  assert.equal(result.granted, false);
  assert.ok(elapsed >= 350, `expected to wait ~400ms, got ${elapsed}`);
});

test('concurrent claim attempts grant exactly one holder', async (t) => {
  const { fx, a, b } = await setup(t);
  const [ra, rb] = await Promise.all([
    claimResource(fx.dataDir, { fromSessionId: a, resource: 'build:proj-a', env: fx.env }),
    claimResource(fx.dataDir, { fromSessionId: b, resource: 'build:proj-a', env: fx.env })
  ]);
  assert.equal([ra, rb].filter((r) => r.granted).length, 1);
  assert.equal([ra, rb].filter((r) => !r.granted).length, 1);
  assert.equal(listLeases(fx.dataDir).length, 1);
});

test('resource validation and self resolution errors are explicit', async (t) => {
  const { fx, a } = await setup(t);
  const missing = await claimResource(fx.dataDir, { fromSessionId: a, resource: '', env: fx.env });
  assert.equal(missing.error.code, 'missing_resource');
  const control = await claimResource(fx.dataDir, { fromSessionId: a, resource: 'bad\u0001name', env: fx.env });
  assert.equal(control.error.code, 'bad_resource');
  const noSelf = await claimResource(fx.dataDir, { fromSessionId: '', resource: 'build:x', env: fx.env });
  assert.equal(noSelf.error.code, 'session_required');
});
