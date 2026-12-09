// Types for sign.js (plain JavaScript so the web page can load it unchanged).

export declare const SIGNATURE_MAX_AGE_MS: number;
export declare const HEADER_TIME: 'X-LifeLog-Time';
export declare const HEADER_NONCE: 'X-LifeLog-Nonce';
export declare const HEADER_SIGNATURE: 'X-LifeLog-Signature';

export declare function isNonce(s: unknown): s is string;
export declare function toHex(bytes: Uint8Array): string;
export declare function healthProof(token: string, nonce: string): string;
export declare function requestBase(method: string, path: string, time: number | string, nonce: string, bodyHashHex: string): string;
export declare function signRequest(
  token: string,
  method: string,
  path: string,
  body: string,
  time: number,
  nonce: string,
): Record<'X-LifeLog-Time' | 'X-LifeLog-Nonce' | 'X-LifeLog-Signature', string>;
export declare function sha256Hex(text: string): string;
export declare function hmacHex(key: string, text: string): string;
export declare function sha256(data: Uint8Array): Uint8Array;
export declare function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array;
