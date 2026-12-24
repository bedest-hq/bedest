import path from "node:path";
import {
  access,
  constants,
  mkdir,
  open,
  type FileHandle,
} from "node:fs/promises";
import { logger } from "../../logger/logger";
import {
  IByteRange,
  IObjectHead,
  IProvider,
  IStoredObject,
} from "../interfaces/IProvider";

const CHUNK_BYTES = 64 * 1024;

/**
 * Streams bytes `start` to `end` (inclusive) of a file. Reads them itself:
 * `Bun.file().slice().stream()` returns the whole file on Bun 1.2.20. The
 * file is opened on the first read, so an unused stream holds nothing.
 */
const streamPart = (
  filePath: string,
  { start, end }: IByteRange,
): ReadableStream<Uint8Array> => {
  let handle: FileHandle | undefined;
  let position = start;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          handle ??= await open(filePath, "r");
          const size = Math.min(CHUNK_BYTES, end - position + 1);
          const chunk = new Uint8Array(size);
          const { bytesRead } = await handle.read(chunk, 0, size, position);
          if (bytesRead === 0) {
            throw new Error("The file ended before the requested range");
          }
          controller.enqueue(chunk.subarray(0, bytesRead));
          position += bytesRead;
          if (position > end) {
            await handle.close();
            controller.close();
          }
        } catch (err) {
          await handle?.close();
          throw err;
        }
      },
      async cancel() {
        await handle?.close();
      },
    },
    { highWaterMark: 0 },
  );
};

export class ProviderLocal implements IProvider {
  private basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  /** The storage directory exists (created if needed) and is writable. */
  async healthCheck(): Promise<void> {
    await mkdir(this.basePath, { recursive: true });
    await access(this.basePath, constants.W_OK);
  }

  async upload(key: string, body: Buffer | ArrayBuffer): Promise<void> {
    const fullPath = path.join(this.basePath, key);

    try {
      await Bun.write(fullPath, body);
    } catch (err) {
      logger.error(
        { err, key, path: fullPath },
        "Failed to upload file locally",
      );
      throw new Error("Local storage upload failed", { cause: err });
    }
  }

  async delete(key: string): Promise<void> {
    const fullPath = path.join(this.basePath, key);
    const file = Bun.file(fullPath);

    try {
      const exists = await file.exists();
      if (!exists) {
        return;
      }

      await file.delete();
    } catch (err) {
      logger.error(
        { err, key, path: fullPath },
        "Failed to delete file locally",
      );
      // Propagate: the purge job decides whether to retry [BUG-03].
      throw new Error("Local storage delete failed", { cause: err });
    }
  }

  /** Streams the file; null when it does not exist, other errors throw [BUG-18]. */
  async download(
    key: string,
    range?: IByteRange,
  ): Promise<IStoredObject | null> {
    const filePath = path.join(this.basePath, key);
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      return null;
    }
    const contentType = file.type || undefined;
    if (range && range.start < file.size) {
      const end = Math.min(range.end, file.size - 1);
      return {
        stream: streamPart(filePath, { start: range.start, end }),
        contentLength: end - range.start + 1,
        contentType,
        range: { start: range.start, end, size: file.size },
      };
    }
    return { stream: file.stream(), contentLength: file.size, contentType };
  }

  /** Size and type (from the key extension); null when missing [FEAT-12]. */
  async head(key: string): Promise<IObjectHead | null> {
    const file = Bun.file(path.join(this.basePath, key));
    if (!(await file.exists())) {
      return null;
    }
    return { contentLength: file.size, contentType: file.type || undefined };
  }
}
