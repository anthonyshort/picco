import { randomBytes } from "node:crypto";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { tool, type Plugin, type ToolContext } from "@picco-agent/core";
import * as z from "zod";

/**
 * Host-owned source access. Implementations must authorise every caller and return a bounded
 * snapshot.
 */
export interface SharingSource {
  read(
    input: { sourceId: string; revision: number },
    ctx: ToolContext,
  ): Promise<{ bytes: Uint8Array; contentType: string }>;
  reserve(key: string, ctx: ToolContext): Promise<void>;
  authoriseUnpublish(key: string, ctx: ToolContext): Promise<void>;
}

/**
 * Storage boundary for testing or custom transports.
 */
export interface SharingStorage {
  put(key: string, bytes: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

/**
 * R2 credentials and a public bucket configured by the host.
 */
export interface R2SharingOptions {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl: string;
  source: SharingSource;
  storage?: SharingStorage;
}

/**
 * Publish source snapshots to a dedicated public R2 bucket.
 */
export function r2Sharing(opts: R2SharingOptions): Plugin {
  if (
    !/^[a-f0-9]{32}$/i.test(opts.accountId) ||
    !opts.bucket ||
    !opts.accessKeyId ||
    !opts.secretAccessKey
  ) {
    throw new Error("r2 sharing: account ID, bucket and credentials are required");
  }
  const base = new URL(opts.publicBaseUrl);
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  ) {
    throw new Error("r2 sharing: publicBaseUrl must be an HTTPS origin");
  }
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${opts.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
  const storage: SharingStorage = opts.storage ?? {
    async put(key, bytes, contentType, signal) {
      await client.send(
        new PutObjectCommand({
          Bucket: opts.bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          CacheControl: "no-store",
        }),
        { abortSignal: signal },
      );
    },
    async delete(key, signal) {
      await client.send(new DeleteObjectCommand({ Bucket: opts.bucket, Key: key }), {
        abortSignal: signal,
      });
    },
  };
  return {
    name: "r2-sharing",
    tools: [
      tool({
        name: "share_publish",
        description:
          "Publish a source as a public snapshot. Anyone with the link can access it; use only when explicitly requested.",
        input: z.object({
          sourceId: z.string().min(1).max(1000),
          revision: z.number().int().nonnegative(),
        }),
        async execute({ sourceId, revision }, ctx) {
          const snapshot = await opts.source.read({ sourceId, revision }, ctx);
          const key = `shares/${randomBytes(24).toString("hex")}`;
          await opts.source.reserve(key, ctx);
          try {
            await storage.put(key, snapshot.bytes, snapshot.contentType, ctx.signal);
          } catch {
            throw new Error(
              `Publication outcome unknown. Inspect the bucket before retrying; object key: ${key}`,
            );
          }
          return JSON.stringify({ key, url: new URL(key, base).href });
        },
      }),
      tool({
        name: "share_unpublish",
        description:
          "Remove a previously published snapshot by its returned key. Cached or downloaded copies may remain.",
        input: z.object({ key: z.string().regex(/^shares\/[a-f0-9]{48}$/) }),
        async execute({ key }, ctx) {
          await opts.source.authoriseUnpublish(key, ctx);
          try {
            await storage.delete(key, ctx.signal);
          } catch {
            throw new Error(
              `Removal outcome unknown. Inspect the bucket before retrying; object key: ${key}`,
            );
          }
          return JSON.stringify({ key, removed: true });
        },
      }),
    ],
  };
}
