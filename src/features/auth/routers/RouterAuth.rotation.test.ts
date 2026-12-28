import { describe, it, expect, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { createTestUser, test_db } from "@/common/tests/TestManager.test";
import { ErrorHandler } from "@/infrastructure/error/ErrorHandler";
import { RouterUser } from "@f/user/routers/RouterUser";
import { EUserRole } from "@f/user/enums/EUserRole";
import { SRevokedRefreshToken } from "@f/session/schemas/SRevokedRefreshToken";
import { SSession } from "@f/session/schemas/SSession";
import ServiceSession from "@f/session/services/ServiceSession";
import { RouterAuth } from "./RouterAuth";

const app = new Elysia().use(ErrorHandler).use(RouterAuth).use(RouterUser);

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .filter((c) => !c.endsWith("="))
    .join("; ");

const login = async (email: string) => {
  const res = await app.handle(
    new Request("http://localhost/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "test_password" }),
    }),
  );
  expect(res.status).toBe(200);
  return cookiesOf(res);
};

const refresh = (cookie: string) =>
  app.handle(
    new Request("http://localhost/auth/refresh", {
      method: "POST",
      headers: { Cookie: cookie },
    }),
  );

const self = (cookie: string) =>
  app.handle(
    new Request("http://localhost/user/self", { headers: { Cookie: cookie } }),
  );

const logout = (cookie: string) =>
  app.handle(
    new Request("http://localhost/auth/logout", {
      method: "POST",
      headers: { Cookie: cookie },
    }),
  );

const sessionsOf = (userId: string) =>
  test_db
    .select({ id: SSession.id, familyId: SSession.familyId })
    .from(SSession)
    .where(eq(SSession.userId, userId));

/** A user without the session that `createTestUser` opens. */
const createUser = async () => {
  const { user } = await createTestUser(EUserRole.USER);
  await test_db.delete(SSession).where(eq(SSession.userId, user.id));
  return user;
};

/** Makes the rotations of a user's only login look `seconds` old. */
const ageRotations = async (userId: string, seconds: number) => {
  const [session] = await sessionsOf(userId);
  const aged = await test_db
    .update(SRevokedRefreshToken)
    .set({ revokedAt: new Date(Date.now() - seconds * 1000) })
    .where(eq(SRevokedRefreshToken.familyId, session.familyId))
    .returning();
  expect(aged.length).toBeGreaterThan(0);
};

describe("SEC-09: refresh-token rotation", () => {
  it("[SEC-09] two concurrent refreshes with the same token → both 200, one session", async () => {
    const user = await createUser();
    const cookie = await login(user.email);

    // Make the race deterministic: whoever looks the session up first waits
    // (max 50 ms) until the other request has looked it up too. The real
    // lookup result is returned unchanged.
    const lookup = ServiceSession.find.bind(ServiceSession);
    const waiting: Array<() => void> = [];
    const barrier = spyOn(ServiceSession, "find").mockImplementation(
      async (c, id) => {
        const row = await lookup(c, id);
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length >= 2) {
            waiting.forEach((release) => release());
          } else {
            setTimeout(resolve, 50);
          }
        });
        return row;
      },
    );

    const results = await Promise.all([
      refresh(cookie),
      refresh(cookie),
    ]).finally(() => barrier.mockRestore());
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    // Whichever answer the browser keeps, it works.
    for (const res of results) {
      expect((await self(cookiesOf(res))).status).toBe(200);
    }
    expect(await sessionsOf(user.id)).toHaveLength(1);
  });

  it("[SEC-09] reusing a refresh token long after its rotation → 401 and the whole token family is revoked", async () => {
    const user = await createUser();
    const original = await login(user.email);

    const rotated = await refresh(original);
    expect(rotated.status).toBe(200);
    const current = cookiesOf(rotated);
    expect((await self(current)).status).toBe(200);
    await ageRotations(user.id, 31);
    const otherDevice = await login(user.email);

    // The stolen, already-used token is presented again.
    expect((await refresh(original)).status).toBe(401);

    // Every session descending from it is gone ...
    expect((await self(current)).status).toBe(401);
    expect((await refresh(current)).status).toBe(401);
    // ... but an unrelated login of the same user is not.
    expect((await self(otherDevice)).status).toBe(200);
  });

  it("[SEC-09] a client that never received the answer gets the same session again", async () => {
    const user = await createUser();
    const original = await login(user.email);

    // The answer is lost: the connection dropped or the page was closed.
    expect((await refresh(original)).status).toBe(200);
    const [issued] = await sessionsOf(user.id);
    await ageRotations(user.id, 25);

    const again = await refresh(original);
    expect(again.status).toBe(200);
    expect((await self(cookiesOf(again))).status).toBe(200);
    // No second session that a thief could keep beside the real one.
    expect((await sessionsOf(user.id)).map((s) => s.id)).toEqual([issued.id]);
  });

  it("[SEC-09] a token replayed in the grace period is still caught later", async () => {
    const user = await createUser();
    const original = await login(user.email);
    const owner = cookiesOf(await refresh(original));
    const thief = cookiesOf(await refresh(original));

    // Both hold the same session; the next one of them to refresh wins …
    const next = await refresh(owner);
    expect(next.status).toBe(200);
    await ageRotations(user.id, 31);
    // … and the other one gives the theft away.
    expect((await refresh(thief)).status).toBe(401);
    expect((await self(cookiesOf(next))).status).toBe(401);
  });

  it("[SEC-09] the grace period does not bring back a session that was logged out", async () => {
    const user = await createUser();
    const original = await login(user.email);
    const current = cookiesOf(await refresh(original));
    expect((await logout(current)).status).toBe(200);

    expect((await refresh(original)).status).toBe(401);
    expect(await sessionsOf(user.id)).toHaveLength(0);
  });
});
