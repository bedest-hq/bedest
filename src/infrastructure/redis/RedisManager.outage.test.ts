import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { logger } from "../logger/logger";
import { RedisManager } from "./RedisManager";

/** A Redis server that knows just enough for ioredis to call it ready. */
const startServer = (port = 0) => {
  const commands: string[] = [];
  const sockets = new Set<{ terminate: () => void }>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port,
    socket: {
      open: (socket) => void sockets.add(socket),
      close: (socket) => void sockets.delete(socket),
      data(socket, data) {
        for (const part of data
          .toString()
          .split(/^\*\d+\r\n/m)
          .slice(1)) {
          const words = part.split("\r\n").filter((_, i) => i % 2 === 1);
          commands.push(words.join(" ").toLowerCase());
          const info = "redis_version:7.0.0\r\nloading:0";
          socket.write(
            words[0].toLowerCase() === "info"
              ? `$${info.length}\r\n${info}\r\n`
              : "+OK\r\n",
          );
          if (words[0].toLowerCase() === "quit") {
            socket.end();
          }
        }
      },
    },
  });
  return {
    port: server.port,
    commands,
    stop() {
      server.stop(true);
      sockets.forEach((socket) => socket.terminate());
    },
  };
};

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) {
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
};

/** A connection that is up but refuses every command. */
class FailingConnection extends EventEmitter {
  status = "ready";
  disconnected = false;
  private readonly fail = () => Promise.reject(new Error("READONLY"));
  get = this.fail;
  set = this.fail;
  del = this.fail;
  eval = this.fail;
  publish = this.fail;
  subscribe = this.fail;
  psubscribe = this.fail;
  unsubscribe = this.fail;
  punsubscribe = this.fail;
  quit = this.fail;
  disconnect() {
    this.disconnected = true;
  }
}

describe("RedisManager during an outage", () => {
  let redis: RedisManager;
  let restore: () => void;
  const logged: string[] = [];

  beforeEach(() => {
    redis = new RedisManager();
    logged.length = 0;
    const record = (message: unknown) => void logged.push(String(message));
    const spies = [
      spyOn(logger, "info").mockImplementation(record),
      spyOn(logger, "warn").mockImplementation(record),
      spyOn(logger, "error").mockImplementation(record),
    ];
    restore = () => spies.forEach((spy) => spy.mockRestore());
  });
  afterEach(async () => {
    await redis.close();
    restore();
  });

  it("[BUG-09] reconnects, subscribes again and logs each change once", async () => {
    let server = startServer();
    try {
      redis.init(`redis://127.0.0.1:${server.port}`);
      const ready = () =>
        redis.isAvailable() &&
        redis.isPublisherReady() &&
        redis.isSubscriberReady();
      await until(ready);
      await redis.subscribe("events:x", () => undefined);
      await redis.psubscribe("events:*", () => undefined);

      server.stop();
      await until(() => logged.filter((m) => m.includes("lost")).length === 3);
      expect(redis.isEnabled()).toBe(true);
      expect(redis.isAvailable()).toBe(false);

      server = startServer(server.port);
      await until(ready);
      await until(() => server.commands.includes("psubscribe events:*"));
      expect(server.commands).toContain("subscribe events:x");
      const connected = logged.filter((m) => m.endsWith(" connected"));
      expect(connected).toHaveLength(6);
      expect(logged.filter((m) => m.includes("lost"))).toHaveLength(3);

      // The sockets report their end a moment after close(): wait for it, or
      // the messages appear in the next test.
      await redis.close();
      await until(() => logged.filter((m) => m.includes("lost")).length === 6);
    } finally {
      await redis.close();
      server.stop();
    }
  });

  it("answers as if there were no Redis when a command fails", async () => {
    const connection = new FailingConnection();
    redis.setClientsForTesting(connection, connection, connection);

    expect(await redis.get("k")).toBeNull();
    await redis.set("k", "v");
    await redis.set("k", "v", 60);
    await redis.del("k");
    expect(await redis.incrementWindow("k", 1000)).toBeNull();
    expect(await redis.decrementWindow("k")).toBe(false);
    await redis.publish("events:x", "1");
    await redis.subscribe("events:x", () => undefined);
    await redis.psubscribe("events:*", () => undefined);
    connection.emit("ready");
    await until(() => logged.some((m) => m.includes("re-subscribe failed")));
    expect(logged).toHaveLength(10);
    expect(logged.every((m) => m.endsWith("READONLY"))).toBe(true);

    await redis.unsubscribe("events:x");
    await redis.punsubscribe("events:*");
    await redis.close();
    expect(connection.disconnected).toBe(true);
    expect(redis.isEnabled()).toBe(false);
  });

  it("does nothing while the connection is down", async () => {
    const connection = new FailingConnection();
    connection.status = "reconnecting";
    redis.setClientsForTesting(connection, connection, connection);

    expect(await redis.get("k")).toBeNull();
    await redis.set("k", "v");
    await redis.del("k");
    expect(await redis.incrementWindow("k", 1000)).toBeNull();
    expect(await redis.decrementWindow("k")).toBe(false);
    await redis.publish("events:x", "1");
    expect(logged).toEqual([]);
  });

  it("a callback that throws does not stop the others", () => {
    const connection = new FailingConnection();
    redis.setClientsForTesting(connection, connection, connection);
    const received: string[] = [];
    const broken = () => {
      throw new Error("broken");
    };
    void redis.subscribe("events:x", broken);
    void redis.subscribe("events:x", (_, m) => received.push(m));
    void redis.psubscribe("events:*", broken);
    void redis.psubscribe("events:*", (_p, _c, m) => received.push(m));

    connection.emit("message", "events:x", "1");
    connection.emit("pmessage", "events:*", "events:x", "2");
    expect(received).toEqual(["1", "2"]);
    expect(logged.filter((m) => m.includes("callback error"))).toHaveLength(2);
  });
});
