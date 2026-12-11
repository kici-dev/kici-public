/**
 * S3-backed cache storage; AWS SDK v3 modules load only when S3 storage is configured.
 *
 * TTL metadata headers:
 *   x-amz-meta-created-at      -- ISO timestamp of creation
 *   x-amz-meta-last-accessed-at -- ISO timestamp of last access
 *
 * TTL is enforced lazily: expired items are deleted on access.
 */

import {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { CacheMetadata, CacheStorage } from './types.js';
import { createLogger, createS3Client, type S3StaticCredentials } from '@kici-dev/shared';

const logger = createLogger({ prefix: 's3-cache' });

/** Pre-signed download URL expiry in seconds (15 minutes) */
const PRESIGNED_URL_EXPIRY_SECONDS = 900;

/** Pre-signed upload URL expiry in seconds (30 minutes -- uploads take longer) */
const UPLOAD_URL_EXPIRY_SECONDS = 1800;

export interface S3CacheStorageOptions {
  bucket: string;
  prefix: string;
  ttlMs: number;
  region?: string;
  /** Custom endpoint URL for S3-compatible services (e.g., SeaweedFS, LocalStack) */
  endpoint?: string;
  /**
   * Endpoint for pre-signed URLs (upload and download) instead of `endpoint`, e.g. when the
   * orchestrator reaches S3 on localhost but agents need a container DNS name.
   */
  externalEndpoint?: string;
  /**
   * Endpoint for the pre-signed URL a developer machine running `kici run remote` PUTs the
   * overlay to, which may differ from the orchestrator's and agents' (compose DNS name vs the
   * host CLI's localhost). When unset, `getInternalUploadUrl` signs with `externalEndpoint`,
   * else `endpoint`.
   */
  uploadEndpoint?: string;
  /** Path-style instead of virtual-hosted-style access (most S3-compatible services need it). */
  forcePathStyle?: boolean;
  /**
   * Explicit credentials. When unset, the SDK default credential chain applies:
   * the process environment, the shared config files, an instance role.
   */
  credentials?: S3StaticCredentials;
  /** The shared-config profile the default credential chain reads. */
  profile?: string;
}

export class S3CacheStorage implements CacheStorage {
  private readonly client: S3Client;
  /** Pre-signing client: externalEndpoint when configured. */
  private readonly presignClient: S3Client;
  /** Client for the developer upload URL: uploadEndpoint, else the presign client. */
  private readonly uploadPresignClient: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly ttlMs: number;
  /** False once the backend answered a conditional self-copy with `501 NotImplemented`. */
  private conditionalCopySupported = true;

  constructor(options: S3CacheStorageOptions) {
    this.bucket = options.bucket;
    this.prefix = options.prefix;
    this.ttlMs = options.ttlMs;
    this.client = createS3Client(options);

    if (options.externalEndpoint) {
      this.presignClient = createS3Client({
        ...options,
        endpoint: options.externalEndpoint,
      });
    } else {
      this.presignClient = this.client;
    }

    this.uploadPresignClient = options.uploadEndpoint
      ? createS3Client({ ...options, endpoint: options.uploadEndpoint })
      : this.presignClient;
  }

  // -- Helpers --

  private objectKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  /** Check if metadata indicates an expired item, honoring a per-op TTL override. */
  private isExpired(meta: CacheMetadata, ttlMsOverride?: number): boolean {
    const ttl = ttlMsOverride ?? this.ttlMs;
    const lastAccessed = new Date(meta.lastAccessedAt).getTime();
    return Date.now() - lastAccessed > ttl;
  }

  /** Null when the object does not exist (NoSuchKey/NotFound). */
  private async readMeta(key: string): Promise<CacheMetadata | null> {
    return (await this.readHead(key))?.meta ?? null;
  }

  /** TTL metadata plus the ETag of its version; null when the object does not exist. */
  private async readHead(key: string): Promise<{ meta: CacheMetadata; etag?: string } | null> {
    try {
      const head = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(key),
        }),
      );

      const createdAt = head.Metadata?.['created-at'] ?? '';
      const lastAccessedAt = head.Metadata?.['last-accessed-at'] ?? '';

      if (!createdAt || !lastAccessedAt) return null;

      return { meta: { createdAt, lastAccessedAt }, ...(head.ETag && { etag: head.ETag }) };
    } catch (err: unknown) {
      if (this.isNotFoundError(err)) return null;
      throw this.headFailure(key, err);
    }
  }

  /**
   * S3 answers a failed HEAD with no body, so the SDK has no error code to read: a 403 reaches
   * the caller as `UnknownError`. The wrapper names the request, the bucket, the key and the
   * HTTP status instead.
   */
  private headFailure(key: string, err: unknown): Error {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    const reason = err instanceof Error ? err.message : String(err);
    return new Error(
      `S3 HeadObject of ${this.bucket}/${this.objectKey(key)} failed with HTTP ${status ?? 'unknown status'}: ${reason}`,
      { cause: err },
    );
  }

  /**
   * Updates metadata by self-copy, conditional on `etag` (the version the caller read). A
   * self-copy is a whole-object write: unconditioned, one racing a `put()` of the key can write
   * the older body back, reverting a cache pointer to a deleted tarball. `CopySourceIfMatch`
   * pins the copied bytes; `IfMatch` refuses the write unless the key still holds that version.
   *
   * Returns false when the object was replaced since the read (`412`) or is being replaced
   * (`409 ConditionalRequestConflict`): the newer write stamps its own metadata.
   *
   * A backend without conditional copies answers `501 NotImplemented`; the copy reruns
   * unconditionally, and later copies skip the condition.
   */
  private async updateMeta(key: string, meta: CacheMetadata, etag?: string): Promise<boolean> {
    const condition = this.conditionalCopySupported ? etag : undefined;
    try {
      await this.copyOntoItself(key, meta, condition);
      return true;
    } catch (err: unknown) {
      if (!condition) throw err;
      if (this.isPreconditionFailedError(err) || this.isConditionalConflictError(err)) {
        return false;
      }
      if (!this.isNotImplementedError(err)) throw err;
      this.conditionalCopySupported = false;
      logger.warn(
        'The object store does not implement conditional copies; refreshing cache metadata unconditionally',
        { bucket: this.bucket },
      );
      await this.copyOntoItself(key, meta, undefined);
      return true;
    }
  }

  /** Copy an object onto itself with new TTL metadata, conditional on `etag` when given. */
  private async copyOntoItself(key: string, meta: CacheMetadata, etag?: string): Promise<void> {
    const objectKey = this.objectKey(key);
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        CopySource: `${this.bucket}/${objectKey}`,
        MetadataDirective: 'REPLACE',
        Metadata: {
          'created-at': meta.createdAt,
          'last-accessed-at': meta.lastAccessedAt,
        },
        ...(etag && { CopySourceIfMatch: etag, IfMatch: etag }),
      }),
    );
  }

  /** A failed conditional request (PreconditionFailed, 412). */
  private isPreconditionFailedError(err: unknown): boolean {
    return this.hasErrorShape(err, 'PreconditionFailed', 412);
  }

  /** A conditional write that raced another write (ConditionalRequestConflict, 409). */
  private isConditionalConflictError(err: unknown): boolean {
    return this.hasErrorShape(err, 'ConditionalRequestConflict', 409);
  }

  /** A request the backend does not implement (NotImplemented, 501). */
  private isNotImplementedError(err: unknown): boolean {
    return this.hasErrorShape(err, 'NotImplemented', 501);
  }

  private hasErrorShape(err: unknown, name: string, status: number): boolean {
    if (typeof err !== 'object' || err === null) return false;
    if ((err as { name?: string }).name === name) return true;
    const code = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    return code === status;
  }

  /** NoSuchKey, NotFound or 404. */
  private isNotFoundError(err: unknown): boolean {
    if (typeof err !== 'object' || err === null) return false;
    const name = (err as { name?: string }).name;
    if (name === 'NoSuchKey' || name === 'NotFound') return true;
    const code = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    return code === 404;
  }

  // -- CacheStorage interface --

  async put(key: string, data: Buffer | string): Promise<void> {
    const now = new Date().toISOString();
    const body = typeof data === 'string' ? Buffer.from(data) : data;

    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: this.objectKey(key),
        Body: body,
        Metadata: {
          'created-at': now,
          'last-accessed-at': now,
        },
      },
    });

    await upload.done();
  }

  async get(key: string, ttlMsOverride?: number): Promise<Buffer | null> {
    const head = await this.readHead(key);
    if (!head) return null;
    const { meta, etag } = head;

    if (this.isExpired(meta, ttlMsOverride)) {
      await this.deleteObject(key);
      return null;
    }

    let data: Buffer;
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(key),
        }),
      );

      if (!response.Body) return null;

      data = Buffer.from(await response.Body.transformToByteArray());
    } catch (err: unknown) {
      if (this.isNotFoundError(err)) return null;
      throw err;
    }

    // Best-effort touch: a failed metadata update must not lose already-fetched data.
    try {
      meta.lastAccessedAt = new Date().toISOString();
      await this.updateMeta(key, meta, etag);
    } catch {
      // Transient S3 errors or concurrent deletes must not discard cached data.
    }

    return data;
  }

  async has(key: string, ttlMsOverride?: number): Promise<boolean> {
    const meta = await this.readMeta(key);
    if (!meta) return false;

    if (this.isExpired(meta, ttlMsOverride)) {
      await this.deleteObject(key);
      return false;
    }

    return true;
  }

  async delete(key: string): Promise<boolean> {
    // S3 delete is idempotent, so HEAD first to report existence.
    const meta = await this.readMeta(key);
    const existed = meta !== null;

    await this.deleteObject(key);
    return existed;
  }

  async touch(key: string): Promise<void> {
    const head = await this.readHead(key);
    if (!head) return;

    head.meta.lastAccessedAt = new Date().toISOString();
    await this.updateMeta(key, head.meta, head.etag);
  }

  async getUrl(key: string, ttlMsOverride?: number): Promise<string | null> {
    const meta = await this.readMeta(key);
    if (!meta) return null;

    if (this.isExpired(meta, ttlMsOverride)) {
      await this.deleteObject(key);
      return null;
    }

    const url = await getSignedUrl(
      this.presignClient,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
      }),
      { expiresIn: PRESIGNED_URL_EXPIRY_SECONDS },
    );

    return url;
  }

  presignedGetTtlSeconds(): number {
    return PRESIGNED_URL_EXPIRY_SECONDS;
  }

  async getUploadUrl(key: string): Promise<string> {
    const objectKey = this.objectKey(key);
    return getSignedUrl(
      this.presignClient,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        // Two-phase: the orchestrator sets metadata via initMeta() after the agent confirms.
      }),
      { expiresIn: UPLOAD_URL_EXPIRY_SECONDS },
    );
  }

  async getInternalUploadUrl(key: string): Promise<string> {
    const objectKey = this.objectKey(key);
    return getSignedUrl(
      this.uploadPresignClient,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      }),
      { expiresIn: UPLOAD_URL_EXPIRY_SECONDS },
    );
  }

  async initMeta(key: string): Promise<void> {
    const objectKey = this.objectKey(key);
    const now = new Date().toISOString();
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        CopySource: `${this.bucket}/${objectKey}`,
        MetadataDirective: 'REPLACE',
        Metadata: {
          'created-at': now,
          'last-accessed-at': now,
        },
      }),
    );
  }

  async list(subPrefix: string): Promise<string[]> {
    const fullPrefix = this.objectKey(subPrefix);
    const items: { key: string; created: number }[] = [];
    let token: string | undefined;
    do {
      const resp = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: fullPrefix,
          ContinuationToken: token,
        }),
      );
      for (const obj of resp.Contents ?? []) {
        if (!obj.Key) continue;
        items.push({
          key: obj.Key.slice(this.prefix.length),
          created: obj.LastModified ? obj.LastModified.getTime() : 0,
        });
      }
      token = resp.IsTruncated ? resp.NextContinuationToken : undefined;
    } while (token);
    items.sort((a, b) => b.created - a.created); // newest first
    return items.map((i) => i.key);
  }

  async getMetadata(key: string): Promise<CacheMetadata | null> {
    return this.readMeta(key);
  }

  async getObjectSize(key: string): Promise<number | null> {
    try {
      const head = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(key),
        }),
      );
      return head.ContentLength ?? null;
    } catch (err: unknown) {
      if (this.isNotFoundError(err)) return null;
      throw this.headFailure(key, err);
    }
  }

  async copy(srcKey: string, destKey: string): Promise<void> {
    const srcObj = this.objectKey(srcKey);
    const destObj = this.objectKey(destKey);
    const now = new Date().toISOString();
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: destObj,
        CopySource: `${this.bucket}/${srcObj}`,
        MetadataDirective: 'REPLACE',
        Metadata: { 'created-at': now, 'last-accessed-at': now },
      }),
    );
  }

  // -- Internal --

  /** Delete an S3 object. Idempotent (doesn't error if missing). */
  private async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(key),
        }),
      );
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) throw err;
    }
  }
}
