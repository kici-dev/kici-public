/**
 * Join tokens: creation, lookup and claim.
 *
 * Token format: kici_join_v1.<base64url(routing_json)>.<random_256bit_hex>
 * - Routing JSON: { orgId, routingKey, expiry, role }. A lookup key only: the
 *   row the token was stored as decides the role and routing a claim returns.
 * - Secret: 32 random bytes as hex. The database stores token_hash =
 *   SHA-256(secret), never the secret.
 *
 * A row is found by its hash (claimByHash, readByHash), or by its routing fields
 * plus a proof the caller checks against each candidate hash
 * (resolveLiveTokenByRouting).
 */

import { randomBytes, randomUUID } from 'node:crypto';

import { OrchRole } from '@kici-dev/engine';
import { createLogger, sha256 } from '@kici-dev/shared';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { z } from 'zod';

const joinTokenLogger = createLogger({ prefix: 'join-token' });

/** Silence the module logger, e.g. while a CLI emits JSON on stdout. */
export function silenceJoinTokenLogger(): void {
  joinTokenLogger.silent = true;
}

const TOKEN_PREFIX = 'kici_join_v1';
const DEFAULT_EXPIRY_MS = 3600_000; // 1 hour

export const TOKEN_ALREADY_USED_MESSAGE =
  'Join token has already been used. Create a new token with: kici-admin peer create-token';

export const TOKEN_EXPIRED_MESSAGE =
  'Join token has expired. Create a new token with: kici-admin peer create-token';

export const INVALID_JOIN_TOKEN_MESSAGE = 'Invalid join token';

/** Rows sharing one routing triple that a lookup will try; bounds HMAC work per request. */
export const JOIN_TOKEN_ROUTING_CANDIDATE_CAP = 16;

export type JoinTokenRole = OrchRole;

export interface TokenRouting {
  orgId: string;
  routingKey: string;
  expiry: number; // Unix epoch ms
  role: JoinTokenRole;
}

/** The routing fields a presented token claims. A lookup key only: the row decides. */
export type JoinRoutingClaim = Pick<TokenRouting, 'orgId' | 'routingKey' | 'expiry'>;

/** A consumed (or same-instance re-validated) join token, as the database records it. */
export interface ClaimedJoinToken {
  /** Hex SHA-256 of the token secret (`join_tokens.token_hash`). */
  tokenHash: string;
  /** From `routing_info`, never from the presented token. */
  routing: TokenRouting;
  /** From the `role` column. */
  role: JoinTokenRole;
}

export const ResolvedJoinTokenStatus = z.enum(['live', 'expired', 'unknown']);
export type ResolvedJoinTokenStatus = z.infer<typeof ResolvedJoinTokenStatus>;
export type ResolvedJoinToken =
  | { status: typeof ResolvedJoinTokenStatus.enum.live; tokenHash: string }
  | { status: typeof ResolvedJoinTokenStatus.enum.expired }
  | { status: typeof ResolvedJoinTokenStatus.enum.unknown };

const joinRoutingClaimSchema = z
  .object({ orgId: z.string().min(1), routingKey: z.string().min(1), expiry: z.number().finite() })
  .passthrough();

/** Read a `routing_info` value (object, or a JSON string) and the `role` column. */
function routingFromRow(
  routingInfo: unknown,
  role: unknown,
): { routing: TokenRouting; role: JoinTokenRole } {
  const raw = typeof routingInfo === 'string' ? JSON.parse(routingInfo) : routingInfo;
  const parsed = joinRoutingClaimSchema.parse(raw);
  const rowRole = OrchRole.parse(role);
  return {
    role: rowRole,
    routing: {
      orgId: parsed.orgId,
      routingKey: parsed.routingKey,
      expiry: parsed.expiry,
      role: rowRole,
    },
  };
}

interface JoinTokenManagerDeps {
  db: Kysely<any>;
}

export class JoinTokenManager {
  constructor(private readonly deps: JoinTokenManagerDeps) {}

  /** Returns the full token string, available only at creation time. */
  async createToken(opts: {
    orgId: string;
    routingKey: string;
    createdBy: string;
    role?: JoinTokenRole;
    expiryMs?: number;
  }): Promise<string> {
    const expiryMs = opts.expiryMs ?? DEFAULT_EXPIRY_MS;
    // Whole milliseconds: the routing lookup compares expiry as text, so a
    // fractional --expiry-hours never reaches the stored routing.
    const expiry = Date.now() + Math.floor(expiryMs);
    const role = opts.role ?? OrchRole.enum.coordinator;

    const routing: TokenRouting = {
      orgId: opts.orgId,
      routingKey: opts.routingKey,
      expiry,
      role,
    };

    const secret = randomBytes(32);
    const routingB64 = Buffer.from(JSON.stringify(routing)).toString('base64url');
    const secretHex = secret.toString('hex');
    const token = `${TOKEN_PREFIX}.${routingB64}.${secretHex}`;

    await this.deps.db
      .insertInto('join_tokens' as any)
      .values({
        id: randomUUID(),
        token_hash: tokenHashOf(secretHex),
        routing_info: JSON.stringify(routing),
        role,
        created_by: opts.createdBy,
        expires_at: new Date(expiry),
      })
      .execute();

    joinTokenLogger.info('Created join token', {
      orgId: opts.orgId,
      routingKey: opts.routingKey,
    });
    return token;
  }

  /**
   * Peer token mode: claim the row the presented token's secret hashes to. Role and
   * routing come from the row (`claimByHash`), never from the token's routing part.
   *
   * Self-healing reuse: the same joining peer (`peerInstanceId`) can re-consume
   * the token until `expires_at`, so a peer that lost its credential re-presents
   * the token in its env and gets a fresh credential without an operator action.
   * Bounding reuse by `expires_at` and the consuming instanceId keeps a leaked
   * token useless beyond the instance that first consumed it.
   */
  async validateAndConsumeToken(
    token: string,
    consumedBy: string,
    peerInstanceId: string,
  ): Promise<ClaimedJoinToken> {
    return this.claimByHash(tokenHashOf(parseToken(token).secretHex), consumedBy, peerInstanceId);
  }

  /**
   * Find the row whose proof the caller accepts, among rows whose routing matches
   * the claimed routing. Consumption state is not checked here; `claimByHash` owns it.
   * At most JOIN_TOKEN_ROUTING_CANDIDATE_CAP rows, newest first, are offered.
   */
  async resolveLiveTokenByRouting(
    claimed: JoinRoutingClaim,
    accepts: (tokenHash: string) => boolean,
  ): Promise<ResolvedJoinToken> {
    const rows = (await this.deps.db
      .selectFrom('join_tokens' as any)
      .select(['token_hash', 'expires_at'] as any)
      // Compared as text, so one malformed row cannot fail a cast for the whole query.
      .where(sql`routing_info->>'orgId'`, '=', claimed.orgId)
      .where(sql`routing_info->>'routingKey'`, '=', claimed.routingKey)
      .where(sql`routing_info->>'expiry'`, '=', String(claimed.expiry))
      .orderBy('created_at' as any, 'desc')
      .limit(JOIN_TOKEN_ROUTING_CANDIDATE_CAP)
      .execute()) as Array<{ token_hash: string; expires_at: Date | string }>;

    for (const row of rows) {
      if (!accepts(row.token_hash)) continue;
      return new Date(row.expires_at).getTime() > Date.now()
        ? { status: ResolvedJoinTokenStatus.enum.live, tokenHash: row.token_hash }
        : { status: ResolvedJoinTokenStatus.enum.expired };
    }
    return { status: ResolvedJoinTokenStatus.enum.unknown };
  }

  /**
   * Atomically consume the row with this hash, or re-validate it for the instance
   * that consumed it (self-healing reuse, bounded by expires_at). Routing and role
   * come from the row.
   *
   * One UPDATE ... WHERE consumed_at IS NULL wins the claim across a shared-DB
   * multi-coordinator mesh; every other concurrent caller gets
   * TOKEN_ALREADY_USED_MESSAGE, the message peer-handler's idempotent retry keys on.
   * On a 0-row claim, a follow-up SELECT tells not-found, expired, already-used and
   * reusable-by-the-same-instance apart.
   */
  async claimByHash(
    tokenHash: string,
    consumedBy: string,
    consumerInstanceId: string,
  ): Promise<ClaimedJoinToken> {
    const claimed = (await this.deps.db
      .updateTable('join_tokens' as any)
      .set({
        consumed_at: new Date(),
        consumed_by: consumedBy,
        consumed_by_instance: consumerInstanceId,
      })
      .where('token_hash', '=', tokenHash)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', new Date())
      .returning(['routing_info', 'role'] as any)
      .executeTakeFirst()) as { routing_info: unknown; role: unknown } | undefined;

    if (claimed) {
      joinTokenLogger.info('Consumed join token', {
        consumedBy,
        consumerInstanceId,
        tokenFingerprint: tokenFingerprint(tokenHash),
      });
      return { tokenHash, ...routingFromRow(claimed.routing_info, claimed.role) };
    }

    const row = (await this.deps.db
      .selectFrom('join_tokens' as any)
      .select(['routing_info', 'role', 'expires_at', 'consumed_at', 'consumed_by_instance'] as any)
      .where('token_hash', '=', tokenHash)
      .executeTakeFirst()) as
      | {
          routing_info: unknown;
          role: unknown;
          expires_at: Date | string;
          consumed_at: Date | null;
          consumed_by_instance: string | null;
        }
      | undefined;

    if (!row) throw new Error(INVALID_JOIN_TOKEN_MESSAGE);
    // Expiry first, so an expired-and-consumed token gets the expiry message for anyone.
    if (new Date(row.expires_at).getTime() <= Date.now()) throw new Error(TOKEN_EXPIRED_MESSAGE);
    if (row.consumed_at) {
      if (row.consumed_by_instance === consumerInstanceId) {
        joinTokenLogger.info('Re-validated join token for returning instance', {
          consumedBy,
          consumerInstanceId,
          tokenFingerprint: tokenFingerprint(tokenHash),
        });
        return { tokenHash, ...routingFromRow(row.routing_info, row.role) };
      }
      throw new Error(TOKEN_ALREADY_USED_MESSAGE);
    }
    // Unconsumed, yet the claim failed: lost an expiry race between the UPDATE and this SELECT.
    throw new Error(INVALID_JOIN_TOKEN_MESSAGE);
  }

  /** Role and routing of the row with this hash, or null. */
  async readByHash(
    tokenHash: string,
  ): Promise<{ routing: TokenRouting; role: JoinTokenRole } | null> {
    const row = (await this.deps.db
      .selectFrom('join_tokens' as any)
      .select(['routing_info', 'role'] as any)
      .where('token_hash', '=', tokenHash)
      .executeTakeFirst()) as { routing_info: unknown; role: unknown } | undefined;
    return row ? routingFromRow(row.routing_info, row.role) : null;
  }

  /** Join tokens, newest first. The token hash never leaves the database. */
  async listTokens(filter: { createdBy?: string } = {}): Promise<JoinTokenRecord[]> {
    let query = this.deps.db
      .selectFrom('join_tokens' as any)
      .select([
        'id',
        'routing_info',
        'role',
        'created_by',
        'created_at',
        'expires_at',
        'consumed_at',
        'consumed_by',
        'consumed_by_instance',
      ] as any)
      .orderBy('created_at' as any, 'desc');
    if (filter.createdBy !== undefined) {
      query = query.where('created_by', '=', filter.createdBy);
    }
    const rows = (await query.execute()) as Array<{
      id: string;
      routing_info: unknown;
      role: unknown;
      created_by: string;
      created_at: Date;
      expires_at: Date;
      consumed_at: Date | null;
      consumed_by: string | null;
      consumed_by_instance: string | null;
    }>;
    return rows.map((row) => {
      const { routing, role } = routingFromRow(row.routing_info, row.role);
      return {
        id: row.id,
        role,
        orgId: routing.orgId,
        routingKey: routing.routingKey,
        createdBy: row.created_by,
        createdAt: new Date(row.created_at),
        expiresAt: new Date(row.expires_at),
        consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
        consumedBy: row.consumed_by,
        consumedByInstance: row.consumed_by_instance,
      };
    });
  }

  /**
   * Delete the join tokens the selector matches. A deleted token no longer
   * joins a peer, and the peer that consumed it can no longer re-present it.
   * Credentials already issued from it stay valid.
   *
   * @returns the number of deleted tokens
   */
  async revokeTokens(selector: JoinTokenSelector): Promise<number> {
    const query = this.deps.db.deleteFrom('join_tokens' as any);
    const result = await (
      'id' in selector
        ? query.where('id', '=', selector.id)
        : query.where('created_by', '=', selector.createdBy)
    ).executeTakeFirst();
    const revoked = Number(result.numDeletedRows);
    joinTokenLogger.info('Revoked join tokens', { ...selector, revoked });
    return revoked;
  }
}

/** A join token row as `listTokens` returns it. */
export interface JoinTokenRecord {
  id: string;
  role: JoinTokenRole;
  orgId: string;
  routingKey: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  /** The coordinator that processed the claim. */
  consumedBy: string | null;
  /** The joining peer that consumed the token. */
  consumedByInstance: string | null;
}

/** Which join tokens `revokeTokens` deletes: one token by id, or every token of one attribution. */
export type JoinTokenSelector = { id: string } | { createdBy: string };

/**
 * A JoinTokenManager with its own connection pool, for tests against a real
 * cluster DB. Mirrors `createPeerCredentialStoreFromUrl`.
 */
export function createJoinTokenManagerFromUrl(
  databaseUrl: string,
  opts?: { maxConnections?: number },
): { manager: JoinTokenManager; dispose: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: opts?.maxConnections ?? 3 });
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
  const manager = new JoinTokenManager({ db });
  return {
    manager,
    dispose: async () => {
      await db.destroy();
    },
  };
}

/**
 * Detects the "already been used" error from validateAndConsumeToken(), which
 * peer-handler.ts treats as recoverable: sibling peer-clients of one peer
 * identity race on a shared token across a shared-DB mesh. Other validation
 * failures (expired, not found, bad parse) MUST NOT be treated as recoverable.
 */
export function isTokenAlreadyUsedError(err: unknown): boolean {
  return err instanceof Error && err.message === TOKEN_ALREADY_USED_MESSAGE;
}

// --- Pure functions ---

export function parseToken(token: string): {
  routing: TokenRouting;
  routingB64: string;
  secretHex: string;
} {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    throw new Error(`Invalid join token format. Expected: ${TOKEN_PREFIX}.<routing>.<secret>`);
  }

  const routingJson = Buffer.from(parts[1], 'base64url').toString('utf-8');
  const routing = JSON.parse(routingJson) as TokenRouting;

  if (!routing.orgId || !routing.routingKey || !routing.expiry) {
    throw new Error('Invalid join token routing data');
  }

  return { routing, routingB64: parts[1], secretHex: parts[2] };
}

/** Hex SHA-256 of a token secret: the value `join_tokens.token_hash` stores. */
export function tokenHashOf(secretHex: string): string {
  return sha256(Buffer.from(secretHex, 'hex'));
}

/** A log-safe tag for a token hash. Never log the hash itself: it is the join key root. */
export function tokenFingerprint(tokenHash: string): string {
  return sha256(`kici-join-log:${tokenHash}`).slice(0, 12);
}

/** Decode the base64url routing part of a token into its lookup fields. */
export function decodeJoinRouting(routingB64: string): JoinRoutingClaim {
  const json = Buffer.from(routingB64, 'base64url').toString('utf-8');
  const parsed = joinRoutingClaimSchema.parse(JSON.parse(json));
  return { orgId: parsed.orgId, routingKey: parsed.routingKey, expiry: parsed.expiry };
}
