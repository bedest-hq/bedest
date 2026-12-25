import { describe, it, expect } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { test_owner_db } from "@/common/tests/TestManager.test";
import { runMigrations } from "./Migrate";

const journal = (await Bun.file("drizzle/meta/_journal.json").json()) as {
  entries: Array<{ idx: number; when: number; tag: string }>;
};

describe("Migrate", () => {
  it("[OPS-01][FEAT-02] applies the committed migrations with the runtime migrator and is idempotent", async () => {
    // TestManager already migrated this database; running again must be a
    // no-op and the migration history must match the committed journal.
    await runMigrations(test_owner_db, "drizzle");
    await runMigrations(test_owner_db, "drizzle");

    const res = await test_owner_db.execute(
      sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`,
    );
    expect(res.rows[0]).toEqual({ n: journal.entries.length });
  });

  it("fails when a migration merged in later is older than the applied ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drizzle-"));
    try {
      await cp("drizzle", dir, { recursive: true });
      const last = journal.entries[journal.entries.length - 1];
      const late = { ...last, when: last.when - 1, tag: "9999_late" };
      await Bun.write(
        join(dir, "meta/_journal.json"),
        JSON.stringify({ ...journal, entries: [...journal.entries, late] }),
      );
      await Bun.write(join(dir, "9999_late.sql"), "SELECT 1;");

      const error = await runMigrations(test_owner_db, dir).then(
        () => "none",
        (err: unknown) => String(err),
      );
      expect(error).toContain("1 migration(s) skipped");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
