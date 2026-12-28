import { describe, expect, it } from "vitest";
import { silentLogger, type ToolContext } from "@picco-agent/core";
import { r2Sharing, type SharingSource, type SharingStorage } from "./index.js";

const ctx: ToolContext = { caller: { kind: "host" }, logger: silentLogger() };

describe("r2Sharing", () => {
  it("snapshots an authorised revision, reserves before upload, and authorises deletion", async () => {
    const events: string[] = [];
    const source: SharingSource = {
      async read(input, caller) {
        expect(input).toEqual({ sourceId: "file", revision: 3 });
        expect(caller).toBe(ctx);
        events.push("read");
        return { bytes: new Uint8Array([1, 2]), contentType: "text/plain" };
      },
      async reserve(key) {
        events.push(`reserve:${key}`);
      },
      async authoriseUnpublish(key) {
        events.push(`authorise:${key}`);
      },
    };
    const storage: SharingStorage = {
      async put(key, bytes, contentType) {
        events.push(`put:${key}`);
        expect([...bytes]).toEqual([1, 2]);
        expect(contentType).toBe("text/plain");
      },
      async delete(key) {
        events.push(`delete:${key}`);
      },
    };
    const plugin = r2Sharing({
      accountId: "a".repeat(32),
      bucket: "public",
      accessKeyId: "x",
      secretAccessKey: "y",
      publicBaseUrl: "https://files.example",
      source,
      storage,
    });
    const publish = plugin.tools![0]!;
    const unpublish = plugin.tools![1]!;
    const result = JSON.parse(
      (await publish.execute({ sourceId: "file", revision: 3 }, ctx)) as string,
    );
    expect(result.key).toMatch(/^shares\/[a-f0-9]{48}$/);
    expect(result.url).toBe(`https://files.example/${result.key}`);
    await unpublish.execute({ key: result.key }, ctx);
    expect(events).toEqual([
      "read",
      `reserve:${result.key}`,
      `put:${result.key}`,
      `authorise:${result.key}`,
      `delete:${result.key}`,
    ]);
    const another = JSON.parse(
      (await publish.execute({ sourceId: "file", revision: 3 }, ctx)) as string,
    );
    expect(another.key).not.toBe(result.key);
    expect(unpublish.input.safeParse({ key: "shares/../../other" }).success).toBe(false);
  });

  it("retains the reserved key when upload outcome is unknown and denies unauthorised deletion", async () => {
    let reserved = "";
    let deleted = false;
    const plugin = r2Sharing({
      accountId: "a".repeat(32),
      bucket: "public",
      accessKeyId: "x",
      secretAccessKey: "y",
      publicBaseUrl: "https://files.example",
      source: {
        async read() {
          return { bytes: new Uint8Array(), contentType: "text/plain" };
        },
        async reserve(key) {
          reserved = key;
        },
        async authoriseUnpublish() {
          throw new Error("denied");
        },
      },
      storage: {
        async put() {
          throw new Error("network error");
        },
        async delete() {
          deleted = true;
        },
      },
    });
    let error = "";
    try {
      await plugin.tools![0]!.execute({ sourceId: "file", revision: 1 }, ctx);
    } catch (err) {
      error = String(err);
    }
    expect(reserved).toMatch(/^shares\/[a-f0-9]{48}$/);
    expect(error).toContain(
      `Publication outcome unknown. Inspect the bucket before retrying; object key: ${reserved}`,
    );
    await expect(plugin.tools![1]!.execute({ key: reserved }, ctx)).rejects.toThrow("denied");
    expect(deleted).toBe(false);
  });

  it("does not upload when source access or ownership reservation fails", async () => {
    let put = false;
    let failRead = true;
    const plugin = r2Sharing({
      accountId: "a".repeat(32),
      bucket: "public",
      accessKeyId: "x",
      secretAccessKey: "y",
      publicBaseUrl: "https://files.example",
      source: {
        async read() {
          if (failRead) throw new Error("stale revision");
          return { bytes: new Uint8Array(), contentType: "text/plain" };
        },
        async reserve() {
          throw new Error("reservation failed");
        },
        async authoriseUnpublish() {},
      },
      storage: {
        async put() {
          put = true;
        },
        async delete() {},
      },
    });
    await expect(plugin.tools![0]!.execute({ sourceId: "file", revision: 1 }, ctx)).rejects.toThrow(
      "stale revision",
    );
    failRead = false;
    await expect(plugin.tools![0]!.execute({ sourceId: "file", revision: 1 }, ctx)).rejects.toThrow(
      "reservation failed",
    );
    expect(put).toBe(false);
  });
});
