import { describe, it, expect } from "bun:test";
import { stat } from "node:fs/promises";
import { ProviderLocal } from "./ProviderLocal";

/** A fresh directory under test_uploads/ (removed after the run, TST-06). */
const freshDir = () => `./test_uploads/provider-local-${crypto.randomUUID()}`;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("ProviderLocal", () => {
  it("[BUG-18] healthCheck creates the storage directory", async () => {
    const dir = freshDir();
    await new ProviderLocal(dir).healthCheck();
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  it("[BUG-18] upload, head, streamed download and delete of one object", async () => {
    const provider = new ProviderLocal(freshDir());
    await provider.upload("tenant/a.png", PNG.buffer);

    expect(await provider.head("tenant/a.png")).toEqual({
      contentLength: PNG.byteLength,
      contentType: "image/png",
    });
    const object = await provider.download("tenant/a.png");
    expect(object?.contentLength).toBe(PNG.byteLength);
    expect(
      new Uint8Array(await new Response(object?.stream).arrayBuffer()),
    ).toEqual(PNG);

    await provider.delete("tenant/a.png");
    expect(await provider.head("tenant/a.png")).toBeNull();
    expect(await provider.download("tenant/a.png")).toBeNull();
    // Deleting a missing object is a no-op.
    await provider.delete("tenant/a.png");
  });

  it("[BUG-03] a failed write throws (the caller removes its PENDING row)", async () => {
    const provider = new ProviderLocal(freshDir());
    await provider.upload("blocker", PNG.buffer);
    // "blocker" is a file, so it cannot be a directory of another key.
    const err = await provider.upload("blocker/child.png", PNG.buffer).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(err)).toContain("Local storage upload failed");
  });

  it("streams exactly the requested range, also across chunks", async () => {
    const provider = new ProviderLocal(freshDir());
    const bytes = Uint8Array.from({ length: 200_000 }, (_, i) => i % 251);
    await provider.upload("video.mp4", bytes.buffer);

    for (const [start, end] of [
      [0, 0],
      [10, 19],
      [1_000, 150_000],
      [199_990, 999_999],
    ]) {
      const last = Math.min(end, bytes.byteLength - 1);
      const object = await provider.download("video.mp4", { start, end });
      expect(object?.range).toEqual({ start, end: last, size: 200_000 });
      expect(object?.contentLength).toBe(last - start + 1);
      const body = await new Response(object?.stream).arrayBuffer();
      expect(Buffer.from(body).equals(bytes.slice(start, last + 1))).toBe(true);
    }
  });

  it("a range stream can be cancelled, and fails when the file is gone", async () => {
    const provider = new ProviderLocal(freshDir());
    await provider.upload("video.mp4", new Uint8Array(200_000).buffer);
    const range = { start: 0, end: 199_999 };

    const cancelled = await provider.download("video.mp4", range);
    const reader = cancelled?.stream.getReader();
    expect((await reader?.read())?.value?.byteLength).toBe(64 * 1024);
    await reader?.cancel();

    const gone = await provider.download("video.mp4", range);
    await provider.delete("video.mp4");
    const err = await gone?.stream
      .getReader()
      .read()
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(String(err)).toContain("ENOENT");
  });
});
