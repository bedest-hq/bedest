import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { Elysia } from "elysia";
import { eq, sql } from "drizzle-orm";
import {
  createTestUser,
  test_db,
  test_env,
  test_tenant,
} from "@/common/tests/TestManager.test";
import { ErrorHandler } from "@/infrastructure/error/ErrorHandler";
import DbManager from "@/infrastructure/database/DbManager";
import { UtilDbReferences } from "@/infrastructure/database/UtilDbReferences";
import StorageManager from "@/infrastructure/storage/StorageManager";
import { EUserRole } from "@f/user/enums/EUserRole";
import { SStorage } from "../schemas/SStorage";
import ServiceStorage from "../services/ServiceStorage";
import { createRouterStorage } from "./RouterStorage";

const app = new Elysia().use(ErrorHandler).use(createRouterStorage(test_env));
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();

const insertFile = async (deletedDaysAgo?: number) => {
  const key = `${crypto.randomUUID()}.png`;
  const [row] = await test_db
    .insert(SStorage)
    .values({
      tenantId: test_tenant.id,
      name: "photo.png",
      key,
      mimeType: "image/png",
      size: 10,
      isDeleted: deletedDaysAgo !== undefined,
      deletedAt:
        deletedDaysAgo === undefined
          ? null
          : new Date(NOW.getTime() - deletedDaysAgo * DAY),
    })
    .returning({ id: SStorage.id });
  return { id: row.id, key };
};

const exists = async (id: string) =>
  (
    await test_db
      .select({ id: SStorage.id })
      .from(SStorage)
      .where(eq(SStorage.id, id))
  ).length === 1;

let cookie = "";
const remove = async (id: string) =>
  (
    await app.handle(
      new Request(`http://localhost/storage/${id}`, {
        method: "DELETE",
        headers: { Cookie: cookie },
      }),
    )
  ).status;

const purge = () =>
  ServiceStorage.purgeDeleted(
    { db: DbManager.get(), nowDatetime: NOW },
    new Date(NOW.getTime() - 30 * DAY),
  );

/** Tables an application adds; the template has never heard of them. */
describe("files used by application tables", () => {
  beforeAll(async () => {
    await test_db.execute(sql`
      CREATE TABLE app_photos (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "fileId" uuid NOT NULL REFERENCES storage_files(id),
        "isDeleted" boolean NOT NULL DEFAULT false
      )`);
    await test_db.execute(sql`
      CREATE TABLE app_covers ("coverId" uuid REFERENCES storage_files(id))`);
  });
  afterAll(async () => {
    await test_db.execute(sql`DROP TABLE app_photos, app_covers`);
  });
  beforeEach(async () => {
    cookie = (await createTestUser(EUserRole.ADMIN)).headers.Cookie;
  });

  it("finds the foreign keys of template and application tables", async () => {
    const refs = await UtilDbReferences.of(DbManager.get(), SStorage);
    const names = refs.map((r) => `${r.table}.${r.column}:${r.softDeletes}`);
    expect(names).toContain("users.avatarId:true");
    expect(names).toContain("app_photos.fileId:true");
    expect(names).toContain("app_covers.coverId:false");
  });

  it("a file in use cannot be deleted (409), also from a table without isDeleted", async () => {
    const photo = await insertFile();
    const cover = await insertFile();
    await test_db.execute(
      sql`INSERT INTO app_photos ("fileId") VALUES (${photo.id})`,
    );
    await test_db.execute(
      sql`INSERT INTO app_covers ("coverId") VALUES (${cover.id})`,
    );
    expect(await remove(photo.id)).toBe(409);
    expect(await remove(cover.id)).toBe(409);
    expect(await remove((await insertFile()).id)).toBe(200);
  });

  it("a soft-deleted row no longer holds the file, but the purge still keeps it", async () => {
    const del = spyOn(StorageManager, "delete").mockResolvedValue();
    try {
      const active = await insertFile();
      const old = await insertFile(40);
      for (const file of [active, old]) {
        await test_db.execute(
          sql`INSERT INTO app_photos ("fileId", "isDeleted") VALUES (${file.id}, true)`,
        );
      }
      const unused = await insertFile(40);

      expect(await remove(active.id)).toBe(200);
      expect(await purge()).toEqual({ purged: 1 });
      expect(del.mock.calls.map((c) => c[0])).toEqual([unused.key]);
      expect(await exists(old.id)).toBe(true);
      expect(await exists(unused.id)).toBe(false);
    } finally {
      del.mockRestore();
    }
  });

  it("a foreign key that appears during the purge keeps the object and the other files are purged", async () => {
    const del = spyOn(StorageManager, "delete").mockResolvedValue();
    // As if the reference was committed right after the check.
    const check = spyOn(UtilDbReferences, "exists").mockResolvedValue(false);
    try {
      const raced = await insertFile(40);
      const unused = await insertFile(40);
      await test_db.execute(
        sql`INSERT INTO app_photos ("fileId") VALUES (${raced.id})`,
      );
      expect(await purge()).toEqual({ purged: 1 });
      expect(del.mock.calls.map((c) => c[0])).toEqual([unused.key]);
      expect(await exists(raced.id)).toBe(true);
    } finally {
      check.mockRestore();
      del.mockRestore();
    }
  });
});
