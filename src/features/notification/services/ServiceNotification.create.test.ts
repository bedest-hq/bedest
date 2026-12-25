import {
  afterEach,
  beforeEach,
  describe,
  it,
  expect,
  spyOn,
  type Mock,
} from "bun:test";
import { treaty } from "@elysiajs/eden";
import {
  createForeignTenant,
  createTestUser,
  test_db,
  test_system_user,
  test_tenant,
} from "@/common/tests/TestManager.test";
import { UtilTenantScope } from "bedest-core";
import DbManager from "@/infrastructure/database/DbManager";
import WsManager from "@/infrastructure/websocket/WsManager";
import { SUser } from "@f/user/schemas/SUser";
import { EUserRole } from "@f/user/enums/EUserRole";
import { EUserStatus } from "@f/user/enums/EUserStatus";
import { eq } from "drizzle-orm";
import { RouterNotification } from "../routers/RouterNotification";
import { SNotification } from "../schemas/SNotification";
import ServiceNotification from "./ServiceNotification";

const api = treaty(RouterNotification);

/** As a job sees it: a tenant, no session. */
const ctx = () => ({
  db: DbManager.get(),
  nowDatetime: new Date(),
  tenantId: test_tenant.id,
});

// Only the socket is replaced: what is stored goes to the real database.
let toUser: Mock<typeof WsManager.publishToUser>;
let toTenant: Mock<typeof WsManager.publishToTenant>;
beforeEach(() => {
  toUser = spyOn(WsManager, "publishToUser").mockImplementation(() => {});
  toTenant = spyOn(WsManager, "publishToTenant").mockImplementation(() => {});
});
afterEach(() => {
  toUser.mockRestore();
  toTenant.mockRestore();
});

const inbox = async (headers: Record<string, string>) => {
  const res = await api.notifications.get({
    headers,
    query: { page: 1, limit: 10 },
  });
  return res.data?.data ?? [];
};

describe("ServiceNotification.create", () => {
  it("stores one row per user and pushes the same item to each of them", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const other = await createTestUser();

    const created = await ServiceNotification.create(ctx(), {
      event: "invoice.paid",
      payload: { invoiceId: "42" },
      to: [a.user.id, b.user.id, a.user.id],
    });

    expect(created).toHaveLength(2);
    for (const { user, headers } of [a, b]) {
      const [item, ...rest] = await inbox(headers);
      expect(rest).toHaveLength(0);
      expect(item).toMatchObject({
        event: "invoice.paid",
        payload: { invoiceId: "42" },
        isRead: false,
      });
      expect(toUser).toHaveBeenCalledWith(
        user.id,
        "notification.created",
        item,
      );
    }
    expect(toUser).toHaveBeenCalledTimes(2);
    expect(await inbox(other.headers)).toHaveLength(0);
  });

  it("leaves out deleted, invited and unknown users", async () => {
    const deleted = await createTestUser();
    const invited = await createTestUser();
    await test_db
      .update(SUser)
      .set({ isDeleted: true })
      .where(eq(SUser.id, deleted.user.id));
    await test_db
      .update(SUser)
      .set({ status: EUserStatus.INVITED })
      .where(eq(SUser.id, invited.user.id));

    const created = await ServiceNotification.create(ctx(), {
      event: "invoice.paid",
      to: [deleted.user.id, invited.user.id, crypto.randomUUID()],
    });

    expect(created).toEqual([]);
    expect(await test_db.select().from(SNotification)).toHaveLength(0);
    expect(toUser).not.toHaveBeenCalled();
  });

  it("does nothing for an empty list", async () => {
    expect(
      await ServiceNotification.create(ctx(), { event: "x", to: [] }),
    ).toEqual([]);
  });

  it("a failing push does not fail the caller", async () => {
    toUser.mockImplementation(() => {
      throw new Error("socket is gone");
    });
    const { user, headers } = await createTestUser();
    const created = await ServiceNotification.create(ctx(), {
      event: "invoice.paid",
      to: [user.id],
    });
    expect(created).toHaveLength(1);
    expect(await inbox(headers)).toHaveLength(1);
  });

  it("createInTx: a rollback stores nothing and nobody is told", async () => {
    const { user, headers } = await createTestUser();
    const c = ctx();
    const attempt = UtilTenantScope.tenantScope(c, async (tx) => {
      await ServiceNotification.createInTx(tx, c, {
        event: "invoice.paid",
        to: [user.id],
      });
      throw new Error("rolled back");
    });
    expect(
      await attempt.then(
        () => "committed",
        (err: unknown) => String(err),
      ),
    ).toContain("rolled back");
    expect(await inbox(headers)).toHaveLength(0);
    expect(toUser).not.toHaveBeenCalled();
  });

  it("a broadcast reaches everyone in the tenant and nobody else", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const foreign = await createForeignTenant();

    const created = await ServiceNotification.create(ctx(), {
      event: "news",
      to: "tenant",
    });

    expect(created).toHaveLength(1);
    expect(await inbox(a.headers)).toHaveLength(1);
    expect(await inbox(b.headers)).toHaveLength(1);
    expect(await inbox(foreign.headers)).toHaveLength(0);
    expect(toTenant).toHaveBeenCalledTimes(1);
    expect(toTenant).toHaveBeenCalledWith(
      test_tenant.id,
      "notification.created",
      expect.objectContaining({ id: created[0].id, event: "news" }),
    );
    expect(toUser).not.toHaveBeenCalled();
  });

  it("never writes to a user of another tenant, not even for a SYSTEM user", async () => {
    const foreign = await createForeignTenant();
    const asSystem = {
      ...ctx(),
      session: {
        userId: test_system_user.id,
        sessionId: crypto.randomUUID(),
        role: EUserRole.SYSTEM,
        isSuperUser: true,
      },
    };
    for (const c of [ctx(), asSystem]) {
      expect(
        await ServiceNotification.create(c, {
          event: "invoice.paid",
          to: [foreign.user.id],
        }),
      ).toEqual([]);
    }
    expect(await inbox(foreign.headers)).toHaveLength(0);
    expect(toUser).not.toHaveBeenCalled();
  });
});
