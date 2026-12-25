import { SUser } from "@f/user/schemas/SUser";
import { EUserStatus } from "@f/user/enums/EUserStatus";
import { logger } from "@/infrastructure/logger/logger";
import WsManager from "@/infrastructure/websocket/WsManager";
import { UtilHttp } from "@/common/utils/UtilHttp";
import { UtilCursor } from "@/common/utils/UtilCursor";
import { SNotification, SNotificationRead } from "../schemas/SNotification";
import { and, count, desc, eq, inArray, lt, or, sql } from "drizzle-orm";

import {
  IApp,
  ITenantApp,
  ITenantUserApp,
  UtilTenantScope,
  type TDbOrTx,
} from "bedest-core";

/** WebSocket event that carries a new notification to its readers. */
export const NOTIFICATION_CREATED = "notification.created";

export interface INotificationInput {
  /** What happened, in the application's own terms ("invoice.paid"). */
  event: string;
  /** What the client needs to write the text and the link, as JSON. */
  payload?: Record<string, unknown>;
  /** Ids of the users to notify, or everyone in the tenant (a broadcast). */
  to: string[] | "tenant";
}

/** A stored notification that is not pushed yet. */
interface ICreatedNotification {
  id: string;
  userId: string | null;
  event: string;
  payload: Record<string, unknown>;
  createdAt: Date | null;
}

class ServiceNotification {
  /**
   * Stores a notification for users of the tenant and pushes it to the open
   * clients. Works without a session, so jobs can call it too.
   *
   *   await ServiceNotification.create(c, {
   *     event: "invoice.paid",
   *     payload: { invoiceId },
   *     to: [ownerId],
   *   });
   *
   * Users who cannot read it (unknown, of another tenant, invited, deleted)
   * are left out, not an error. The result has one row per notification
   * written: an empty one means that nobody was notified.
   */
  async create(c: ITenantApp, input: INotificationInput) {
    const created = await UtilTenantScope.tenantScope(c, (tx) =>
      this.createInTx(tx, c, input),
    );
    this.push(c.tenantId, created);
    return created;
  }

  /**
   * `create` as part of a larger transaction (a tenant or system scope).
   * Nothing is pushed: call `push` with the result after the commit, so
   * that nobody is told about something that was rolled back.
   */
  async createInTx(
    tx: TDbOrTx,
    { tenantId, nowDatetime }: Pick<ITenantApp, "tenantId" | "nowDatetime">,
    { event, payload = {}, to }: INotificationInput,
  ): Promise<ICreatedNotification[]> {
    const base = { tenantId, event, payload, createdAt: nowDatetime };
    const rows =
      to === "tenant"
        ? [{ ...base, isBroadcast: true }]
        : (await this.readers(tx, tenantId, to)).map((userId) => ({
            ...base,
            userId,
          }));
    if (rows.length === 0) {
      return [];
    }
    return await tx.insert(SNotification).values(rows).returning({
      id: SNotification.id,
      userId: SNotification.userId,
      event: SNotification.event,
      payload: SNotification.payload,
      createdAt: SNotification.createdAt,
    });
  }

  /**
   * Those of `userIds` who can read a notification of the tenant. Filters
   * by tenant itself: a SYSTEM user's scope sees every tenant.
   */
  private async readers(tx: TDbOrTx, tenantId: string, userIds: string[]) {
    if (userIds.length === 0) {
      return [];
    }
    const users = await tx
      .select({ id: SUser.id })
      .from(SUser)
      .where(
        and(
          inArray(SUser.id, userIds),
          eq(SUser.tenantId, tenantId),
          eq(SUser.status, EUserStatus.ACTIVE),
          eq(SUser.isDeleted, false),
        ),
      );
    return users.map((user) => user.id);
  }

  /** Sends stored notifications to the open clients; never throws. */
  push(tenantId: string, created: ICreatedNotification[]) {
    for (const { userId, ...rest } of created) {
      // The same fields as an item of GET /notifications.
      const item = { ...rest, isRead: false, readAt: null };
      try {
        if (userId) {
          WsManager.publishToUser(userId, NOTIFICATION_CREATED, item);
        } else {
          WsManager.publishToTenant(tenantId, NOTIFICATION_CREATED, item);
        }
      } catch (err) {
        logger.warn({ err, id: item.id }, "notification: push failed");
      }
    }
  }

  async getAll(
    c: ITenantUserApp,
    query: {
      limit: number;
      page: number;
      unreadOnly?: boolean;
      cursor?: string;
    },
  ) {
    // Decode before opening the transaction: a bad cursor is a 400.
    const cursor =
      query.cursor === undefined ? undefined : UtilCursor.decode(query.cursor);

    return await UtilTenantScope.tenantScope(c, async (tx) => {
      const readJoinCondition = and(
        eq(SNotificationRead.notificationId, SNotification.id),
        eq(SNotificationRead.userId, c.session.userId),
      );

      const baseVisibility = and(
        eq(SNotification.isDeleted, false),
        or(
          eq(SNotification.userId, c.session.userId),
          and(
            eq(SNotification.tenantId, c.tenantId),
            eq(SNotification.isBroadcast, true),
          ),
        ),
      );

      const isReadExpr = sql<boolean>`CASE WHEN ${SNotification.isBroadcast} THEN ${SNotificationRead.id} IS NOT NULL ELSE ${SNotification.isRead} END`;
      const readAtExpr = sql<Date | null>`CASE WHEN ${SNotification.isBroadcast} THEN ${SNotificationRead.readAt} ELSE ${SNotification.readAt} END`;

      const unreadFilter = query.unreadOnly
        ? sql`(CASE WHEN ${SNotification.isBroadcast} THEN ${SNotificationRead.id} IS NULL ELSE ${SNotification.isRead} = false END)`
        : undefined;

      const whereClause = unreadFilter
        ? and(baseVisibility, unreadFilter)
        : baseVisibility;

      const select = () =>
        tx
          .select({
            row: {
              id: SNotification.id,
              event: SNotification.event,
              payload: SNotification.payload,
              isRead: isReadExpr,
              readAt: readAtExpr,
              createdAt: SNotification.createdAt,
            },
            cursorKey: UtilCursor.key(SNotification.createdAt),
          })
          .from(SNotification)
          .leftJoin(SNotificationRead, readJoinCondition)
          .orderBy(desc(SNotification.createdAt), desc(SNotification.id))
          .$dynamic();

      // Keyset mode: no COUNT, no OFFSET [PERF-02].
      if (cursor) {
        const rows = await select()
          .where(
            and(
              whereClause,
              UtilCursor.after(
                SNotification.createdAt,
                SNotification.id,
                cursor,
              ),
            ),
          )
          .limit(query.limit + 1);
        const { data, nextCursor } = UtilCursor.page(rows, query.limit);
        return { data, meta: { limit: query.limit, nextCursor } };
      }

      const [totalRes] = await tx
        .select({ count: count() })
        .from(SNotification)
        .leftJoin(SNotificationRead, readJoinCondition)
        .where(whereClause);

      const total = Number(totalRes.count);
      const rows = await select()
        .where(whereClause)
        .limit(query.limit + 1)
        .offset((query.page - 1) * query.limit);
      const { data, nextCursor } = UtilCursor.page(rows, query.limit);

      return {
        data,
        meta: {
          total,
          page: query.page,
          limit: query.limit,
          totalPages: Math.ceil(total / query.limit),
          nextCursor,
        },
      };
    });
  }

  async markRead(c: ITenantUserApp, id: string) {
    return await UtilTenantScope.tenantScope(c, async (tx) => {
      const [existing] = await tx
        .select({
          userId: SNotification.userId,
          isBroadcast: SNotification.isBroadcast,
          tenantId: SNotification.tenantId,
        })
        .from(SNotification)
        .where(
          and(eq(SNotification.id, id), eq(SNotification.isDeleted, false)),
        )
        .limit(1);

      if (!existing) {
        throw UtilHttp.fail(404);
      }

      if (existing.isBroadcast) {
        if (existing.tenantId !== c.tenantId) {
          throw UtilHttp.fail(403);
        }

        // Idempotent under concurrency: the unique (user, notification)
        // index decides, not a prior SELECT [BUG-05].
        await tx
          .insert(SNotificationRead)
          .values({
            tenantId: c.tenantId,
            notificationId: id,
            userId: c.session.userId,
            readAt: c.nowDatetime,
          })
          .onConflictDoNothing();

        return { success: true };
      }

      if (existing.userId !== c.session.userId) {
        throw UtilHttp.fail(403);
      }

      await tx
        .update(SNotification)
        .set({ isRead: true, readAt: c.nowDatetime })
        .where(eq(SNotification.id, id));

      return { success: true };
    });
  }

  async markAllRead(c: ITenantUserApp) {
    return await UtilTenantScope.tenantScope(c, async (tx) => {
      // 1. Mark personal unread notifications
      await tx
        .update(SNotification)
        .set({ isRead: true, readAt: c.nowDatetime })
        .where(
          and(
            eq(SNotification.userId, c.session.userId),
            eq(SNotification.isRead, false),
            eq(SNotification.isDeleted, false),
          ),
        );

      // 2. Mark unread broadcast notifications by inserting into SNotificationRead
      const unreadBroadcasts = await tx
        .select({ id: SNotification.id })
        .from(SNotification)
        .leftJoin(
          SNotificationRead,
          and(
            eq(SNotificationRead.notificationId, SNotification.id),
            eq(SNotificationRead.userId, c.session.userId),
          ),
        )
        .where(
          and(
            eq(SNotification.tenantId, c.tenantId),
            eq(SNotification.isBroadcast, true),
            eq(SNotification.isDeleted, false),
            sql`${SNotificationRead.id} IS NULL`,
          ),
        );

      if (unreadBroadcasts.length > 0) {
        await tx
          .insert(SNotificationRead)
          .values(
            unreadBroadcasts.map((b) => ({
              tenantId: c.tenantId,
              notificationId: b.id,
              userId: c.session.userId,
              readAt: c.nowDatetime,
            })),
          )
          .onConflictDoNothing();
      }

      return { success: true };
    });
  }

  /**
   * Job notifications.retention [FEAT-08]: soft-deletes notifications
   * created before `olderThan` (NOTIFICATION_RETENTION_DAYS).
   */
  async applyRetention(c: IApp, olderThan: Date) {
    const updated = await UtilTenantScope.systemScope(c.db, (tx) =>
      tx
        .update(SNotification)
        .set({ isDeleted: true, deletedAt: c.nowDatetime })
        .where(
          and(
            eq(SNotification.isDeleted, false),
            lt(SNotification.createdAt, olderThan),
          ),
        )
        .returning({ id: SNotification.id }),
    );
    return { count: updated.length };
  }
}

export default new ServiceNotification();
