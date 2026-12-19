import crypto from 'node:crypto';

const JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0
    ? process.env.JWT_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const JWT_SECRET_BUF = Buffer.from(JWT_SECRET, 'utf8');
const INTERNAL_EDGE_KEY = crypto.randomBytes(32);
const MAX_TOKEN_LEN = 4096;
const HS256_HEADER_B64 = Buffer.from('{"alg":"HS256","typ":"JWT"}', 'utf8').toString('base64url');

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

export function signJwt(payload, expiresInSeconds = 3600, secretOverride = null) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iat: now,
    exp: now + expiresInSeconds,
    ...payload,
  };
  const encodedBody = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${HS256_HEADER_B64}.${encodedBody}`;
  const key = secretOverride ? Buffer.from(secretOverride, 'utf8') : JWT_SECRET_BUF;
  const sig = crypto.createHmac('sha256', key).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

// Verify HMAC-SHA256 signature BEFORE any Base64/JSON parsing so hostile
// forged tokens are rejected without allocating or parsing untrusted JSON.
export function verifyJwt(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LEN) {
    return { verified: false, reason: 'invalid_token' };
  }

  const firstDot = token.indexOf('.');
  if (firstDot <= 0) return { verified: false, reason: 'invalid_token' };
  const secondDot = token.indexOf('.', firstDot + 1);
  if (secondDot <= firstDot + 1 || token.indexOf('.', secondDot + 1) !== -1) {
    return { verified: false, reason: 'invalid_token' };
  }

  const encodedSig = token.slice(secondDot + 1);
  if (encodedSig.length !== 43) {
    // Valid base64url-encoded 32-byte HMAC-SHA256 digest is always 43 chars
    return { verified: false, reason: 'invalid_token' };
  }

  const signingInput = token.slice(0, secondDot);
  const expectedSig = crypto.createHmac('sha256', JWT_SECRET_BUF).update(signingInput).digest();

  let providedSig;
  try {
    providedSig = Buffer.from(encodedSig, 'base64url');
  } catch {
    return { verified: false, reason: 'invalid_token' };
  }

  if (
    expectedSig.length !== providedSig.length ||
    !crypto.timingSafeEqual(expectedSig, providedSig)
  ) {
    return { verified: false, reason: 'invalid_token' };
  }

  // Signature is cryptographically valid; now validate header alg and payload claims
  const encodedHeader = token.slice(0, firstDot);
  if (encodedHeader !== HS256_HEADER_B64) {
    let header;
    try {
      header = JSON.parse(base64UrlDecode(encodedHeader));
    } catch {
      return { verified: false, reason: 'invalid_token' };
    }
    if (!header || header.alg !== 'HS256') {
      return { verified: false, reason: 'invalid_token' };
    }
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(token.slice(firstDot + 1, secondDot)));
  } catch {
    return { verified: false, reason: 'invalid_token' };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { verified: false, reason: 'invalid_token' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp <= now) {
    return { verified: false, reason: 'token_expired' };
  }

  return { verified: true, payload };
}

export function signEdgeProof(sub, role, scopes, requestId) {
  return crypto
    .createHmac('sha256', INTERNAL_EDGE_KEY)
    .update(`${sub}|${role}|${scopes}|${requestId}`)
    .digest('hex');
}

export function verifyEdgeProof(sub, role, scopes, requestId, proof) {
  if (typeof proof !== 'string' || proof.length !== 64) {
    return false;
  }
  const expected = signEdgeProof(sub, role, scopes, requestId);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(proof, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function signStandaloneDispatchProof(requestId) {
  return crypto
    .createHmac('sha256', INTERNAL_EDGE_KEY)
    .update(`core-standalone|${requestId}`)
    .digest('hex');
}

export function verifyStandaloneDispatchProof(requestId, proof) {
  if (typeof proof !== 'string' || proof.length !== 64 || !requestId) {
    return false;
  }
  const expected = signStandaloneDispatchProof(requestId);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(proof, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getJwtSecretStatus() {
  return {
    source: process.env.JWT_SECRET ? 'env' : 'ephemeral-runtime',
  };
}
