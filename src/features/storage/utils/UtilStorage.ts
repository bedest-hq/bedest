import type {
  IByteRange,
  IStoredObject,
} from "@/infrastructure/storage/interfaces/IProvider";
import { UtilHttp } from "@/common/utils/UtilHttp";
import { TEnv } from "@/common/types/TEnv";
import EnvManager from "@/infrastructure/env/EnvManager";
import { UtilEnv } from "@/infrastructure/env/UtilEnv";

/** Types a browser may render in place; everything else is downloaded. */
export const STORAGE_INLINE_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "video/mp4",
  "video/webm",
];

/** Allowed unless STORAGE_ALLOWED_TYPES says otherwise; videos are opt-in. */
export const STORAGE_DEFAULT_ALLOWED_TYPES =
  "image/jpeg,image/png,image/webp,application/pdf";
export const STORAGE_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export type TStorageEnv = Pick<
  TEnv,
  "STORAGE_ALLOWED_TYPES" | "STORAGE_MAX_BYTES"
>;

export class UtilStorage {
  /** The one allowlist used by direct uploads and presigned uploads. */
  static allowedTypes(env: TStorageEnv = EnvManager.get()): string[] {
    return UtilEnv.parseList(env.STORAGE_ALLOWED_TYPES);
  }

  static maxBytes(env: TStorageEnv = EnvManager.get()): number {
    return env.STORAGE_MAX_BYTES;
  }

  static isInline(mimeType: string): boolean {
    return STORAGE_INLINE_TYPES.includes(mimeType);
  }

  /**
   * The part of a `size`-byte file a Range header asks for. Undefined means
   * "send everything": no header, or one a server may ignore (malformed,
   * other units, several ranges). A range outside the file is a 416. A
   * stored object never changes, so If-Range needs no check.
   */
  static parseRange(
    header: string | null | undefined,
    size: number,
  ): IByteRange | undefined {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
    if (!match || (match[1] === "" && match[2] === "")) {
      return undefined;
    }
    const last = size - 1;
    // "bytes=-500": the last 500 bytes.
    const suffix = match[1] === "";
    const start = suffix
      ? Math.max(0, size - Number(match[2]))
      : Number(match[1]);
    const end =
      suffix || match[2] === "" ? last : Math.min(Number(match[2]), last);
    if (!suffix && match[2] !== "" && Number(match[2]) < start) {
      return undefined;
    }
    if (start > last) {
      throw UtilHttp.fail(416, `The file has ${size} bytes`);
    }
    return { start, end };
  }

  /**
   * A streaming response for a stored object: the hardened file headers
   * plus Content-Length and ETag when known; nothing is buffered [BUG-18].
   * A partial object is a 206, which browsers need to seek in a video.
   */
  static fileResponse(
    object: IStoredObject,
    metadata: { mimeType: string; name: string },
    requested: "inline" | "attachment",
  ): Response {
    const headers = new Headers(UtilStorage.fileHeaders(metadata, requested));
    if (object.contentLength !== undefined) {
      headers.set("Content-Length", String(object.contentLength));
    }
    if (object.etag) {
      headers.set("ETag", object.etag);
    }
    headers.set("Accept-Ranges", "bytes");
    if (object.range) {
      const { start, end, size } = object.range;
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    return new Response(object.stream, {
      status: object.range ? 206 : 200,
      headers,
    });
  }

  /**
   * fileResponse for a public file: any site may embed it, and browsers and
   * CDNs may keep it for five minutes (so a file made private or deleted
   * can stay visible that long).
   */
  static publicFileResponse(
    object: IStoredObject,
    metadata: { mimeType: string; name: string },
  ): Response {
    const res = UtilStorage.fileResponse(object, metadata, "inline");
    res.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.headers.set("Cache-Control", "public, max-age=300");
    return res;
  }

  /**
   * Headers for every file response. Only inline-safe types are shown in
   * place; the sandbox CSP and nosniff stop any served content from running
   * script on the API origin.
   */
  static fileHeaders(
    metadata: { mimeType: string; name: string },
    requested: "inline" | "attachment",
  ): Record<string, string> {
    const disposition =
      requested === "inline" && UtilStorage.isInline(metadata.mimeType)
        ? "inline"
        : "attachment";
    return {
      "Content-Type": metadata.mimeType,
      "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(metadata.name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-site",
    };
  }
}

/** Object key extensions come from the (allowlisted) MIME type only [BUG-03]. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "image/avif": "avif",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

export const storageExtensionFor = (mimeType: string): string =>
  EXTENSIONS[mimeType] ?? "bin";
