/**
 * Cryptographically secure client-side session credential generation.
 *
 * Security invariants:
 * - Always generates at least 256 bits (32 bytes) of entropy via Web Crypto CSPRNG
 *   (`crypto.getRandomValues`). Never uses `Math.random()`.
 * - Encodes output as unpadded URL-safe Base64 (`[A-Za-z0-9_-]`, 43 chars for 32 bytes).
 * - Never persists tokens to localStorage, sessionStorage, cookies, or URLs.
 * - Never logs token values.
 */

export type RandomBytesProvider = (byteLength: number) => Uint8Array;

const SESSION_TOKEN_BYTE_LENGTH = 32;
const URL_SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

function defaultRandomBytesProvider(byteLength: number): Uint8Array {
  if (
    typeof globalThis.crypto === 'undefined' ||
    typeof globalThis.crypto.getRandomValues !== 'function'
  ) {
    throw new Error(
      'Cryptographically secure random generator (crypto.getRandomValues) is unavailable.',
    );
  }
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * Encodes arbitrary bytes into RFC 4648 Section 5 unpadded base64url text.
 * Works identically in browser runtimes and Node.js without external libraries.
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  let base64: string;
  if (typeof globalThis.btoa === 'function') {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    base64 = globalThis.btoa(binary);
  } else {
    // Node.js runtime fallback if btoa is unavailable
    const NodeBuffer = (
      globalThis as unknown as {
        Buffer?: { from(data: Uint8Array): { toString(enc: string): string } };
      }
    ).Buffer;
    if (!NodeBuffer) {
      throw new Error('Base64 encoding is unavailable in this runtime.');
    }
    base64 = NodeBuffer.from(bytes).toString('base64');
  }

  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates a 256-bit URL-safe Bearer token for an anonymous VisionFlow session.
 * Accepts an injectable `randomBytesProvider` strictly for deterministic unit tests;
 * production callers always use the browser/runtime Web Crypto CSPRNG.
 */
export function generateSessionBearerToken(
  randomBytesProvider: RandomBytesProvider = defaultRandomBytesProvider,
): string {
  const randomBytes = randomBytesProvider(SESSION_TOKEN_BYTE_LENGTH);
  if (!(randomBytes instanceof Uint8Array) || randomBytes.length < SESSION_TOKEN_BYTE_LENGTH) {
    throw new Error('Session token generator requires at least 32 random bytes.');
  }
  return encodeBase64Url(randomBytes);
}

/**
 * Validates that a candidate Bearer token meets length and URL-safe character constraints.
 */
export function isValidSessionBearerToken(token: string): boolean {
  return URL_SAFE_TOKEN_PATTERN.test(token);
}
