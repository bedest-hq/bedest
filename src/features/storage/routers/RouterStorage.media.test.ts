import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { eq } from "drizzle-orm";
import {
  createForeignTenant,
  createTestUser,
  test_db,
  test_env,
} from "@/common/tests/TestManager.test";
import { createApp } from "@/app/App";
import { ErrorHandler } from "@/infrastructure/error/ErrorHandler";
import StorageManager from "@/infrastructure/storage/StorageManager";
import { ProviderLocal } from "@/infrastructure/storage/providers/ProviderLocal";
import { EUserRole } from "@f/user/enums/EUserRole";
import { STenant } from "@f/tenant/schemas/STenant";
import { EStorageStatus } from "../enums/EStorageStatus";
import { SStorage } from "../schemas/SStorage";
import { UtilStorage } from "../utils/UtilStorage";
import { createRouterStorage } from "./RouterStorage";
import { RouterStoragePublic } from "./RouterStoragePublic";

const appFor = (env: typeof test_env) =>
  new Elysia()
    .use(ErrorHandler)
    .use(createRouterStorage(env))
    .use(RouterStoragePublic);
const app = appFor({
  ...test_env,
  STORAGE_ALLOWED_TYPES: `${test_env.STORAGE_ALLOWED_TYPES},video/mp4`,
});

/** An MP4 header (ftyp box) and 76 numbered bytes: 100 bytes in all. */
const MP4 = new Uint8Array([
  ...[0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d],
  ...[0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32],
  ...Array.from({ length: 76 }, (_, i) => i),
]);

let restore: () => void;
beforeEach(() => {
  restore = StorageManager.useProviderForTesting(
    new ProviderLocal(`./test_uploads/media-${crypto.randomUUID()}`),
  );
});
afterEach(() => {
  restore();
});

const upload = async (cookie: string, isPublic?: boolean, to = app) => {
  const form = new FormData();
  form.append("file", new File([MP4], "reel.mp4", { type: "video/mp4" }));
  if (isPublic !== undefined) {
    form.append("isPublic", String(isPublic));
  }
  return await to.handle(
    new Request("http://localhost/storage/upload", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    }),
  );
};

const uploaded = async (cookie: string, isPublic?: boolean) => {
  const res = await upload(cookie, isPublic);
  expect(res.status).toBe(200);
  const body: { id: string; key: string } = await res.json();
  return body;
};

const get = (path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, { headers }));

const patch = async (id: string, isPublic: boolean, cookie: string) =>
  (
    await app.handle(
      new Request(`http://localhost/storage/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify({ isPublic }),
      }),
    )
  ).status;

describe("videos", () => {
  it("are refused unless STORAGE_ALLOWED_TYPES lists them", async () => {
    const { headers } = await createTestUser();
    const res = await upload(headers.Cookie, undefined, appFor(test_env));
    expect(res.status).toBe(400);
  });

  it("keep their extension and are shown in place", async () => {
    const { headers } = await createTestUser();
    const { id, key } = await uploaded(headers.Cookie);
    expect(key).toEndWith(".mp4");

    const res = await get(`/storage/${id}/view`, headers);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-disposition")).toStartWith("inline;");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP4);
  });

  it("a Range request gets that part only (206), so players can seek", async () => {
    const { headers } = await createTestUser();
    const { id } = await uploaded(headers.Cookie);
    const ranged = (range: string) =>
      get(`/storage/${id}/view`, { ...headers, Range: range });

    const middle = await ranged("bytes=24-33");
    expect(middle.status).toBe(206);
    expect(middle.headers.get("content-range")).toBe("bytes 24-33/100");
    expect(middle.headers.get("content-length")).toBe("10");
    expect(new Uint8Array(await middle.arrayBuffer())).toEqual(
      MP4.slice(24, 34),
    );

    const tail = await ranged("bytes=90-");
    expect(tail.headers.get("content-range")).toBe("bytes 90-99/100");
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(MP4.slice(90));

    expect((await ranged("bytes=100-")).status).toBe(416);
  });
});

describe("UtilStorage.parseRange", () => {
  it("reads single ranges, clamped to the file", () => {
    expect(UtilStorage.parseRange("bytes=0-0", 100)).toEqual({
      start: 0,
      end: 0,
    });
    expect(UtilStorage.parseRange("bytes=50-999", 100)).toEqual({
      start: 50,
      end: 99,
    });
    expect(UtilStorage.parseRange("bytes=-10", 100)).toEqual({
      start: 90,
      end: 99,
    });
    expect(UtilStorage.parseRange("bytes=-999", 100)).toEqual({
      start: 0,
      end: 99,
    });
  });

  it("ignores what a server may ignore", () => {
    for (const header of [
      null,
      undefined,
      "",
      "bytes=-",
      "bytes=9-3",
      "bytes=0-1,5-6",
      "items=0-1",
      "bytes=a-b",
    ]) {
      expect(UtilStorage.parseRange(header, 100)).toBeUndefined();
    }
  });

  it("throws outside the file", () => {
    expect(() => UtilStorage.parseRange("bytes=100-", 100)).toThrow();
    expect(() => UtilStorage.parseRange("bytes=-0", 100)).toThrow();
    expect(() => UtilStorage.parseRange("bytes=0-", 0)).toThrow();
  });
});

describe("public files", () => {
  it("are private by default and 404 for visitors", async () => {
    const { headers } = await createTestUser();
    const { id } = await uploaded(headers.Cookie);
    expect((await get(`/public/files/${id}`)).status).toBe(404);
    // The session route stays closed to visitors.
    expect((await get(`/storage/${id}/view`)).status).toBe(401);
  });

  it("uploaded with isPublic are served without a session, embeddable and cacheable", async () => {
    const { headers } = await createTestUser();
    const { id } = await uploaded(headers.Cookie, true);

    const res = await get(`/public/files/${id}`, { Range: "bytes=0-9" });
    expect(res.status).toBe(206);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP4.slice(0, 10));
    expect((await get(`/storage/${id}/view`)).status).toBe(401);
  });

  it("keep their status and headers behind the application's plugins", async () => {
    const { headers } = await createTestUser();
    const { id } = await uploaded(headers.Cookie, true);
    const res = await createApp(test_env).handle(
      new Request(`http://localhost/api/v1/public/files/${id}`, {
        headers: { Range: "bytes=0-9" },
      }),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-9/100");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
  });

  it("isPublic=false in the form keeps the file private", async () => {
    const { headers } = await createTestUser();
    const { id } = await uploaded(headers.Cookie, false);
    expect((await get(`/public/files/${id}`)).status).toBe(404);
  });

  it("only the uploader or an ADMIN changes the visibility", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const admin = await createTestUser(EUserRole.ADMIN);
    const { id } = await uploaded(owner.headers.Cookie);

    expect(await patch(id, true, other.headers.Cookie)).toBe(403);
    expect((await get(`/public/files/${id}`)).status).toBe(404);
    expect(await patch(id, true, owner.headers.Cookie)).toBe(200);
    expect((await get(`/public/files/${id}`)).status).toBe(200);
    expect(await patch(id, false, admin.headers.Cookie)).toBe(200);
    expect((await get(`/public/files/${id}`)).status).toBe(404);
  });

  it("stop being served when deleted or not READY", async () => {
    const { headers } = await createTestUser();
    for (const change of [
      { isDeleted: true },
      { status: EStorageStatus.PENDING },
    ]) {
      const { id } = await uploaded(headers.Cookie, true);
      await test_db.update(SStorage).set(change).where(eq(SStorage.id, id));
      expect((await get(`/public/files/${id}`)).status).toBe(404);
    }
  });

  it("belong to their tenant: another ADMIN cannot change them, a deleted tenant's are gone", async () => {
    const owner = await createTestUser();
    const foreign = await createForeignTenant(EUserRole.ADMIN);
    const { id } = await uploaded(owner.headers.Cookie, true);

    expect(await patch(id, false, foreign.headers.Cookie)).toBe(404);
    expect((await get(`/public/files/${id}`)).status).toBe(200);

    await test_db
      .update(STenant)
      .set({ isDeleted: true })
      .where(eq(STenant.id, owner.tenant.id));
    expect((await get(`/public/files/${id}`)).status).toBe(404);
  });
});
