// Run with: npm test (in server/). Checks the hand-written SHA-256/HMAC against Node's crypto.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { healthProof, hmacHex, isNonce, requestBase, sha256, sha256Hex, signRequest } from './sign.js';

test('sha256 matches node:crypto across block boundaries', () => {
  for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 100_000]) {
    const data = randomBytes(n);
    assert.equal(Buffer.from(sha256(new Uint8Array(data))).toString('hex'), createHash('sha256').update(data).digest('hex'), `length ${n}`);
  }
});

test('sha256Hex and hmacHex encode text as UTF-8', () => {
  const text = 'Café ☕ 東京 🚆';
  assert.equal(sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  assert.equal(sha256Hex(''), createHash('sha256').update('').digest('hex'));
  for (const key of ['k', 'a'.repeat(64), 'b'.repeat(65), randomBytes(32).toString('hex'), 'ключ']) {
    assert.equal(hmacHex(key, text), createHmac('sha256', key).update(text).digest('hex'), `key length ${key.length}`);
  }
});

test('signRequest is the HMAC of the request base, which covers the body', () => {
  const token = randomBytes(32).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const body = JSON.stringify({ points: [{ ts: 1, lat: -27.4, lon: 153 }] });
  const h = signRequest(token, 'post', '/api/points', body, 1_700_000_000_000, nonce);
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const expected = createHmac('sha256', token).update(requestBase('POST', '/api/points', 1_700_000_000_000, nonce, bodyHash)).digest('hex');
  assert.equal(h['X-LifeLog-Signature'], expected);
  assert.equal(h['X-LifeLog-Time'], '1700000000000');
  assert.equal(h['X-LifeLog-Nonce'], nonce);
  assert.notEqual(signRequest(token, 'POST', '/api/points', body + ' ', 1_700_000_000_000, nonce)['X-LifeLog-Signature'], expected);
});

test('health proofs depend on token and nonce', () => {
  const nonce = 'ab'.repeat(16);
  assert.equal(healthProof('t'.repeat(32), nonce), createHmac('sha256', 't'.repeat(32)).update(`lifelog-health-v1\n${nonce}`).digest('hex'));
  assert.notEqual(healthProof('t'.repeat(32), nonce), healthProof('u'.repeat(32), nonce));
});

test('nonces are 32-64 lowercase hex digits only', () => {
  assert.ok(isNonce('0'.repeat(32)));
  assert.ok(isNonce('f'.repeat(64)));
  assert.ok(!isNonce('0'.repeat(31)));
  assert.ok(!isNonce('F'.repeat(32)));
  assert.ok(!isNonce('0'.repeat(32) + '\n'));
  assert.ok(!isNonce(undefined));
});
