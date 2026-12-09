// Request signing for plain-HTTP (home network) connections, so the API token itself never crosses the network.
//
// Plain JavaScript (not TypeScript) because the timeline web page loads this file as-is; the server and the app
// import it too, and get their types from sign.d.ts. No dependencies and no Node, browser or React Native APIs
// beyond TextEncoder, so it runs the same everywhere.
//
// Two uses:
//  - Proving a server is yours: the phone sends a random nonce to /health; only a server that knows the token can
//    answer with healthProof(token, nonce). Until it does, the phone sends it nothing (no token, no locations).
//  - Signing a request: instead of "Authorization: Bearer <token>", the request carries a timestamp, a random
//    nonce and an HMAC of the method, path, timestamp, nonce and body. Someone watching the network sees the
//    signature but can't get the token back from it, and the server refuses to accept the same nonce twice.

/** How far a signed request's timestamp may be from the server's clock, either way. */
export const SIGNATURE_MAX_AGE_MS = 5 * 60_000;

/** Header names for signed requests. */
export const HEADER_TIME = 'X-LifeLog-Time';
export const HEADER_NONCE = 'X-LifeLog-Nonce';
export const HEADER_SIGNATURE = 'X-LifeLog-Signature';

/** A nonce is 32–64 lowercase hex digits (16–32 random bytes). Restricting it keeps proofs and signatures apart. */
export function isNonce(s) {
  return typeof s === 'string' && /^[0-9a-f]{32,64}$/.test(s);
}

/** Lowercase hex of some bytes. */
export function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

const utf8 = (text) => new TextEncoder().encode(text);

/** The answer a server gives /health?nonce=… to prove it knows the token. */
export function healthProof(token, nonce) {
  return hmacHex(token, `lifelog-health-v1\n${nonce}`);
}

/** The text a request signature covers. The body is included by its SHA-256 (hex). */
export function requestBase(method, path, time, nonce, bodyHashHex) {
  return `lifelog-request-v1\n${method.toUpperCase()}\n${path}\n${time}\n${nonce}\n${bodyHashHex}`;
}

/**
 * Headers for a signed request. `path` is exactly what's requested after the address, query included
 * (e.g. /api/points?from=1&to=2); `body` is the request body as sent ('' for none).
 */
export function signRequest(token, method, path, body, time, nonce) {
  const base = requestBase(method, path, time, nonce, sha256Hex(body));
  return {
    [HEADER_TIME]: String(time),
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: hmacHex(token, base),
  };
}

export function sha256Hex(text) {
  return toHex(sha256(utf8(text)));
}

export function hmacHex(key, text) {
  return toHex(hmacSha256(utf8(key), utf8(text)));
}

// ---- SHA-256 and HMAC (FIPS 180-4, RFC 2104). Checked against Node's crypto in sign.test.ts. ----

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

/** SHA-256 of some bytes (Uint8Array), as 32 bytes. */
export function sha256(data) {
  const len = data.length;
  // Message, a 1 bit, zeros, then the length in bits as a 64-bit number: a whole number of 64-byte blocks.
  const padded = new Uint8Array(Math.ceil((len + 9) / 64) * 64);
  padded.set(data);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
  dv.setUint32(padded.length - 4, (len * 8) >>> 0);

  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15];
      const b = W[i - 2];
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      W[i] = W[i - 16] + s0 + W[i - 7] + s1; // Uint32Array keeps it mod 2^32
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    H[0] += a;
    H[1] += b;
    H[2] += c;
    H[3] += d;
    H[4] += e;
    H[5] += f;
    H[6] += g;
    H[7] += h;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i]);
  return out;
}

/** HMAC-SHA-256 of a message (bytes) with a key (bytes), as 32 bytes. */
export function hmacSha256(key, message) {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? sha256(key) : key);
  const inner = new Uint8Array(64 + message.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i] ^ 0x36;
    outer[i] = block[i] ^ 0x5c;
  }
  inner.set(message, 64);
  outer.set(sha256(inner), 64);
  return sha256(outer);
}
