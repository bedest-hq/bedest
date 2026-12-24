import path from "node:path";
import { access, constants, mkdir } from "node:fs/promises";
import { logger } from "../../logger/logger";
import {
  IByteRange,
  IObjectHead,
  IProvider,
  IStoredObject,
} from "../interfaces/IProvider";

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
    const file = Bun.file(path.join(this.basePath, key));
    if (!(await file.exists())) {
      return null;
    }
    const contentType = file.type || undefined;
    if (range && range.start < file.size) {
      const end = Math.min(range.end, file.size - 1);
      return {
        stream: file.slice(range.start, end + 1).stream(),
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
