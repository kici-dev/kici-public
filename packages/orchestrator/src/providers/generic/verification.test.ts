import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { parseVerificationConfig, verifyGenericWebhook } from './verification.js';
import type {
  HmacVerificationConfig,
  BearerVerificationConfig,
  IpAllowlistVerificationConfig,
  NoneVerificationConfig,
  VerificationConfig,
} from './verification.js';

describe('verifyGenericWebhook', () => {
  describe('hmac_sha256', () => {
    const secret = 'test-webhook-secret';
    const body = '{"event":"deploy","env":"prod"}';

    function computeSignature(payload: string, key: string, prefix = true): string {
      const hmac = createHmac('sha256', key);
      hmac.update(payload, 'utf8');
      const hex = hmac.digest('hex');
      return prefix ? `sha256=${hex}` : hex;
    }

    it('passes with valid sha256= prefixed signature in default header', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      const signature = computeSignature(body, secret);
      const headers = { 'x-signature-256': signature };

      expect(verifyGenericWebhook(body, headers, config)).toBe(true);
    });

    it('passes with valid raw hex signature in default header', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      const signature = computeSignature(body, secret, false);
      const headers = { 'x-signature-256': signature };

      expect(verifyGenericWebhook(body, headers, config)).toBe(true);
    });

    it('fails with invalid signature', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      const headers = {
        'x-signature-256':
          'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      };

      expect(verifyGenericWebhook(body, headers, config)).toBe(false);
    });

    it('fails with missing signature header', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      const headers = {};

      expect(verifyGenericWebhook(body, headers, config)).toBe(false);
    });

    it('uses custom header name', () => {
      const config: HmacVerificationConfig = {
        method: 'hmac_sha256',
        secret,
        headerName: 'x-custom-sig',
      };
      const signature = computeSignature(body, secret);
      const headers = { 'x-custom-sig': signature };

      expect(verifyGenericWebhook(body, headers, config)).toBe(true);
    });

    it('fails with wrong secret', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      const signature = computeSignature(body, 'wrong-secret');
      const headers = { 'x-signature-256': signature };

      expect(verifyGenericWebhook(body, headers, config)).toBe(false);
    });

    it('returns false (not throws) for malformed hex signature with correct string length', () => {
      const config: HmacVerificationConfig = { method: 'hmac_sha256', secret };
      // 64 chars (correct length for SHA256 hex) but invalid hex characters
      const malformedHex = 'zz'.repeat(32);
      const headers = { 'x-signature-256': malformedHex };

      // Should return false, not throw RangeError from timingSafeEqual
      expect(verifyGenericWebhook(body, headers, config)).toBe(false);
    });
  });

  describe('bearer_token', () => {
    const token = 'my-secret-bearer-token';

    it('passes with valid Bearer token in Authorization header', () => {
      const config: BearerVerificationConfig = { method: 'bearer_token', token };
      const headers = { authorization: `Bearer ${token}` };

      expect(verifyGenericWebhook('', headers, config)).toBe(true);
    });

    it('passes with raw token (no Bearer prefix)', () => {
      const config: BearerVerificationConfig = { method: 'bearer_token', token };
      const headers = { authorization: token };

      expect(verifyGenericWebhook('', headers, config)).toBe(true);
    });

    it('fails with invalid token', () => {
      const config: BearerVerificationConfig = { method: 'bearer_token', token };
      const headers = { authorization: 'Bearer wrong-token' };

      expect(verifyGenericWebhook('', headers, config)).toBe(false);
    });

    it('fails with missing authorization header', () => {
      const config: BearerVerificationConfig = { method: 'bearer_token', token };
      const headers = {};

      expect(verifyGenericWebhook('', headers, config)).toBe(false);
    });

    it('uses custom header name', () => {
      const config: BearerVerificationConfig = {
        method: 'bearer_token',
        token,
        headerName: 'x-webhook-token',
      };
      const headers = { 'x-webhook-token': token };

      expect(verifyGenericWebhook('', headers, config)).toBe(true);
    });

    it('rejects token of different length (timing-safe)', () => {
      const config: BearerVerificationConfig = { method: 'bearer_token', token };
      const headers = { authorization: 'short' };

      expect(verifyGenericWebhook('', headers, config)).toBe(false);
    });
  });

  describe('ip_allowlist', () => {
    it('passes with allowed IP', () => {
      const config: IpAllowlistVerificationConfig = {
        method: 'ip_allowlist',
        allowlist: ['10.0.0.1', '10.0.0.2', '192.168.1.100'],
      };

      expect(verifyGenericWebhook('', {}, config, '10.0.0.1')).toBe(true);
      expect(verifyGenericWebhook('', {}, config, '192.168.1.100')).toBe(true);
    });

    it('fails with disallowed IP', () => {
      const config: IpAllowlistVerificationConfig = {
        method: 'ip_allowlist',
        allowlist: ['10.0.0.1', '10.0.0.2'],
      };

      expect(verifyGenericWebhook('', {}, config, '10.0.0.3')).toBe(false);
    });

    it('fails with no client IP', () => {
      const config: IpAllowlistVerificationConfig = {
        method: 'ip_allowlist',
        allowlist: ['10.0.0.1'],
      };

      expect(verifyGenericWebhook('', {}, config)).toBe(false);
      expect(verifyGenericWebhook('', {}, config, undefined)).toBe(false);
    });

    it('fails with empty allowlist', () => {
      const config: IpAllowlistVerificationConfig = {
        method: 'ip_allowlist',
        allowlist: [],
      };

      expect(verifyGenericWebhook('', {}, config, '10.0.0.1')).toBe(false);
    });
  });

  describe('none', () => {
    it('always passes', () => {
      const config: NoneVerificationConfig = { method: 'none' };

      expect(verifyGenericWebhook('', {}, config)).toBe(true);
      expect(verifyGenericWebhook('any body', { 'x-foo': 'bar' }, config)).toBe(true);
    });
  });

  describe('exhaustiveness guard', () => {
    it('throws for an out-of-union verification method', () => {
      // config.method is typed to the union; force an out-of-union value the way a
      // corrupted/ahead-of-parser row would, and assert the switch no longer falls
      // through to a silent undefined return.
      const badConfig = { method: 'future_method' } as unknown as VerificationConfig;
      expect(() => verifyGenericWebhook('{}', {}, badConfig)).toThrow(
        /unsupported verification_method/,
      );
    });
  });
});

describe('parseVerificationConfig', () => {
  // fails-when: api_key is not mapped — the parser then throws for it, which
  // the relay verifier answers as rejected_misconfigured.
  it('maps api_key to a bearer-token check on the configured header', () => {
    expect(parseVerificationConfig('api_key', '{"key":"k1","header":"x-api-key"}')).toEqual({
      method: 'bearer_token',
      token: 'k1',
      headerName: 'x-api-key',
    });
    expect(parseVerificationConfig('api_key', { key: 'k1' })).toEqual({
      method: 'bearer_token',
      token: 'k1',
    });
  });

  it('reads the other methods from JSON text or a parsed object', () => {
    expect(parseVerificationConfig('hmac_sha256', '{"secret":"s","headerName":"x-sig"}')).toEqual({
      method: 'hmac_sha256',
      secret: 's',
      headerName: 'x-sig',
    });
    expect(parseVerificationConfig('bearer_token', { token: 't' })).toEqual({
      method: 'bearer_token',
      token: 't',
    });
    expect(parseVerificationConfig('ip_allowlist', { allowlist: ['10.0.0.1'] })).toEqual({
      method: 'ip_allowlist',
      allowlist: ['10.0.0.1'],
    });
    expect(parseVerificationConfig('none', '{}')).toEqual({ method: 'none' });
  });

  // fails-when: a non-string entry throws — every delivery to the source then
  // answers 500, although its string entries name the sender's IP.
  it('keeps the string entries of an allowlist that also holds other values', () => {
    const config = parseVerificationConfig('ip_allowlist', { allowlist: ['10.0.0.1', 5, null] });
    expect(config).toEqual({ method: 'ip_allowlist', allowlist: ['10.0.0.1'] });
    expect(verifyGenericWebhook('{}', {}, config, '10.0.0.1')).toBe(true);
    // breaks-if-wrong: an IP that no string entry names is still refused.
    expect(verifyGenericWebhook('{}', {}, config, '10.0.0.2')).toBe(false);
  });

  it('throws on a missing field, malformed JSON or an unknown method', () => {
    expect(() => parseVerificationConfig('api_key', '{"header":"x-api-key"}')).toThrow(/key/);
    expect(() => parseVerificationConfig('hmac_sha256', '{"secret":""}')).toThrow(/secret/);
    expect(() => parseVerificationConfig('ip_allowlist', { allowlist: '10.0.0.1' })).toThrow(
      /allowlist/,
    );
    expect(() => parseVerificationConfig('bearer_token', '{not json')).toThrow();
    expect(() => parseVerificationConfig('magic', '{}')).toThrow(/unsupported/);
  });
});
