# Publish public file snapshots to R2

The R2 sharing plugin adds host-side `share_publish` and `share_unpublish` tools. It does not configure a bucket, provide a sharing UI or access Picco Web artefacts by itself. Your host supplies a source adapter that resolves its own identifiers and authorises each call.

Create a dedicated R2 bucket and [enable public access](https://developers.cloudflare.com/r2/buckets/public-buckets/). Configure an R2 API token limited to object read/write on that bucket, with no access to other buckets. Supply its access key and secret through host environment variables. See Cloudflare's [S3 API documentation](https://developers.cloudflare.com/r2/api/s3/api/) for endpoints and permissions.

**Publishing makes the bytes public.** Anyone who obtains the URL can copy or redistribute them. Random keys are not access control. Use a dedicated origin unrelated to the assistant or other sensitive applications, especially for HTML or other active content: published scripts execute with that origin's authority. Do not host it on a domain sharing authentication cookies or other trusted resources. Restrict content types or serve downloads instead if you cannot provide an isolated origin.

```ts
import { r2Sharing } from "@picco-agent/plugin-r2";

const sharing = r2Sharing({
  accountId: process.env.R2_ACCOUNT_ID!,
  bucket: process.env.R2_BUCKET!,
  accessKeyId: process.env.R2_ACCESS_KEY_ID!,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  publicBaseUrl: process.env.R2_PUBLIC_ORIGIN!,
  source: {
    async read({ sourceId, revision }, ctx) {
      // Authorise the caller and snapshot exactly this inspected revision.
      return yourAuthorisedSourceRead(sourceId, revision, ctx);
    },
    async reserve(key, ctx) {
      // Durably associate this key with its owner before any upload.
      await yourOwnershipStoreReserve(key, ctx);
    },
    async authoriseUnpublish(key, ctx) {
      // Verify this caller may remove this key, or throw.
      await yourAuthorisationCheck(key, ctx);
    },
  },
});
// Add sharing to createAgent({ plugins: [...] }).
```

The example's source functions are host-specific placeholders. The adapter must reject unauthorised or missing identities, apply size limits before allocating bytes, and decide which source IDs and content types are permitted. The tool receives no host filesystem paths by default. The host must durably associate each reserved key with its owner before returning from `reserve`, including when the subsequent upload fails; the plugin has no share database. A failed reservation prevents upload. The adapter must refuse a stale revision rather than publish newer content. Treat tool access itself as permission to publish after the source check and require an explicit user request in your assistant's policy.

Each publish creates a new random key and copies the current bytes. Later source edits or deletion do not change the published object. Save the returned key to unpublish it. Unpublish deletes the object after host authorisation; previously downloaded copies and cached responses may remain. `no-store` is requested on uploads, but cache rules can override it. Purge caches separately where needed. Neither operation retries automatically; a failed request may still have taken effect. Inspect the returned object key in R2 before retrying an uncertain operation. Do not unpublish while an upload is still in flight: a late upload can recreate the object after deletion. An uncertain upload may also finish after a deletion, so reconcile the provider state before treating removal as complete.
