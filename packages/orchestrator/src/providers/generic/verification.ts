/**
 * Generic webhook verification module.
 *
 * Supports multiple verification methods for non-GitHub webhook sources:
 * - HMAC-SHA256 signature verification (reuses engine's verifySignature)
 * - Bearer token comparison (constant-time)
 * - IP allowlist (exact match)
 * - None (no verification, always passes)
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { verifySignature } from '@kici-dev/engine/webhook/signature';

export type VerificationMethod = 'hmac_sha256' | 'bearer_token' | 'ip_allowlist' | 'none';

export interface HmacVerificationConfig {
  method: 'hmac_sha256';
  secret: string;
  /** Header containing the signature (default: x-signature-256) */
  headerName?: string;
}

export interface BearerVerificationConfig {
  method: 'bearer_token';
  token: string;
  /** Header containing the token (default: authorization) */
  headerName?: string;
}

export interface IpAllowlistVerificationConfig {
  method: 'ip_allowlist';
  allowlist: string[];
}

export interface NoneVerificationConfig {
  method: 'none';
}

export type VerificationConfig =
  | HmacVerificationConfig
  | BearerVerificationConfig
  | IpAllowlistVerificationConfig
  | NoneVerificationConfig;

/**
 * Parse a source row's `verification_method` + `verification_config` into a
 * `VerificationConfig`. The orchestrator's direct generic route and the relay
 * verifier both call it, so a source verifies the same way on either path.
 *
 * `api_key` is a stored method with no config shape of its own: `{ key, header }`
 * is a bearer-token check on the named header. `pg` returns the JSONB column
 * already parsed, while the INSERT path writes JSON text, so both arrive here.
 *
 * Throws on malformed JSON, a missing required field or an unknown method.
 */
export function parseVerificationConfig(
  method: string,
  rawConfig: string | Record<string, unknown>,
): VerificationConfig {
  const parsed: Record<string, unknown> =
    typeof rawConfig === 'string' ? (JSON.parse(rawConfig) as Record<string, unknown>) : rawConfig;
  const optionalHeader = (value: unknown) =>
    typeof value === 'string' ? { headerName: value } : {};

  switch (method) {
    case 'hmac_sha256': {
      const secret = parsed.secret;
      if (typeof secret !== 'string' || secret.length === 0) {
        throw new Error('hmac_sha256 verification_config missing string secret');
      }
      return { method: 'hmac_sha256', secret, ...optionalHeader(parsed.headerName) };
    }
    case 'bearer_token': {
      const token = parsed.token;
      if (typeof token !== 'string' || token.length === 0) {
        throw new Error('bearer_token verification_config missing string token');
      }
      return { method: 'bearer_token', token, ...optionalHeader(parsed.headerName) };
    }
    case 'api_key': {
      const key = parsed.key;
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('api_key verification_config missing string key');
      }
      return { method: 'bearer_token', token: key, ...optionalHeader(parsed.header) };
    }
    case 'ip_allowlist': {
      const allowlist: unknown = parsed.allowlist;
      if (!Array.isArray(allowlist)) {
        throw new Error('ip_allowlist verification_config missing allowlist array');
      }
      // A non-string entry can never equal a client IP, so it allows nothing;
      // the source's string entries keep working.
      return {
        method: 'ip_allowlist',
        allowlist: allowlist.filter((entry): entry is string => typeof entry === 'string'),
      };
    }
    case 'none':
      return { method: 'none' };
    default:
      throw new Error(`unsupported verification_method: ${method}`);
  }
}

/**
 * Verify a generic webhook request.
 *
 * @param headers - Request headers (lowercase keys)
 * @param clientIp - Client IP address (required for ip_allowlist method)
 * @returns true if verification passes
 */
export function verifyGenericWebhook(
  body: string,
  headers: Record<string, string>,
  config: VerificationConfig,
  clientIp?: string,
): boolean {
  switch (config.method) {
    case 'hmac_sha256':
      return verifyHmac(body, headers, config);
    case 'bearer_token':
      return verifyBearer(headers, config);
    case 'ip_allowlist':
      return verifyIpAllowlist(clientIp, config);
    case 'none':
      return true;
    default: {
      // Compile-time exhaustiveness for the exported function: a new
      // VerificationMethod added without a case here fails to build. Unreachable
      // for a parsed config (parseVerificationConfig throws first for an
      // unknown method), so this throw never fires for a valid config.
      const _exhaustive: never = config;
      throw new Error(
        `unsupported verification_method: ${String((_exhaustive as VerificationConfig).method)}`,
      );
    }
  }
}

/**
 * Verify HMAC-SHA256 signature.
 * Reuses engine's verifySignature for the actual HMAC comparison.
 *
 * Supports two formats:
 * - With "sha256=" prefix (GitHub-style): delegates to engine verifySignature
 * - Raw hex digest: computes HMAC and does timing-safe comparison
 */
function verifyHmac(
  body: string,
  headers: Record<string, string>,
  config: HmacVerificationConfig,
): boolean {
  const headerName = config.headerName ?? 'x-signature-256';
  const signature = headers[headerName];
  if (!signature) {
    return false;
  }

  // If signature has sha256= prefix, delegate to engine's verifySignature
  if (signature.startsWith('sha256=')) {
    return verifySignature(body, signature, config.secret);
  }

  // Otherwise, treat as raw hex digest
  const hmac = createHmac('sha256', config.secret);
  hmac.update(body, 'utf8');
  const expectedHex = hmac.digest('hex');

  if (signature.length !== expectedHex.length) {
    return false;
  }

  const providedBuffer = Buffer.from(signature, 'hex');
  const expectedBuffer = Buffer.from(expectedHex, 'hex');

  // Buffer.from silently drops invalid hex chars, producing a shorter buffer.
  // Compare buffer lengths to avoid timingSafeEqual throwing RangeError.
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Verify bearer token using constant-time comparison.
 */
function verifyBearer(headers: Record<string, string>, config: BearerVerificationConfig): boolean {
  const headerName = config.headerName ?? 'authorization';
  const headerValue = headers[headerName];
  if (!headerValue) {
    return false;
  }

  const token = headerValue.startsWith('Bearer ') ? headerValue.slice(7) : headerValue;

  // Constant-time comparison
  const expectedBuffer = Buffer.from(config.token, 'utf8');
  const providedBuffer = Buffer.from(token, 'utf8');

  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Verify client IP against allowlist (exact match).
 * CIDR range matching can be added later if needed.
 */
function verifyIpAllowlist(
  clientIp: string | undefined,
  config: IpAllowlistVerificationConfig,
): boolean {
  if (!clientIp) {
    return false;
  }
  return config.allowlist.includes(clientIp);
}
