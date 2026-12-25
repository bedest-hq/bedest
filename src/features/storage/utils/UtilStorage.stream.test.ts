import { describe, it, expect } from "bun:test";
import { UtilStorage } from "./UtilStorage";

const CHUNK = 64 * 1024;
const SIZE = 200 * 1024 * 1024;

describe("UtilStorage.fileResponse", () => {
  // Bun 1.3 fails this: it reads the whole file into memory while a slow
  // client downloads, and never notices that the client left.
  it("reads no faster than the client and closes the file when it leaves", async () => {
    let produced = 0;
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (produced >= SIZE) {
            controller.close();
            return;
          }
          produced += CHUNK;
          controller.enqueue(new Uint8Array(CHUNK));
        },
        cancel() {
          cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        UtilStorage.fileResponse(
          { stream, contentLength: SIZE },
          { mimeType: "video/mp4", name: "reel.mp4" },
          "inline",
        ),
    });
    try {
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port: Number(server.port),
        socket: {
          // Takes one packet, then stops reading like a stalled phone.
          data: (s) => void s.pause(),
        },
      });
      socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      await Bun.sleep(400);
      expect(produced).toBeGreaterThan(0);
      expect(produced).toBeLessThan(50 * 1024 * 1024);

      socket.terminate();
      for (let i = 0; i < 40 && cancelled === 0; i++) {
        await Bun.sleep(50);
      }
      expect(cancelled).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});
