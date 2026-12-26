import crypto from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

export function parseWebhookSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || typeof header !== 'string') return null;
  let timestamp: number | null = null;
  let v1: string | null = null;

  for (const part of header.split(',')) {
    const [rawKey, ...rest] = part.trim().split('=');
    const value = rest.join('=').trim();
    if (rawKey === 't') {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || String(parsed) !== value) return null;
      timestamp = parsed;
    } else if (rawKey === 'v1') {
      if (!/^[a-fA-F0-9]{64}$/.test(value)) return null;
      v1 = value.toLowerCase();
    }
  }

  if (timestamp === null || v1 === null) return null;
  return { timestamp, v1 };
}

export function computeWebhookSignature(secret: string, timestampSeconds: number, rawBody: string | Buffer): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestampSeconds}.`);
  hmac.update(rawBody);
  return hmac.digest('hex');
}

export function verifyWebhookSignature(
  secret: string,
  timestampSeconds: number,
  rawBody: string | Buffer,
  providedHex: string,
): boolean {
  const expectedHex = computeWebhookSignature(secret, timestampSeconds, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
