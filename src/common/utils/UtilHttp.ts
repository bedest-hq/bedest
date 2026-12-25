import { InvertedStatusMap, status } from "elysia";
import type { IApiError, IApiErrorDetail } from "../types/IApiError";

const REASONS: Record<number, string | undefined> = InvertedStatusMap;

/** What went wrong, for `UtilHttp.fail`. */
export interface IErrorInfo {
  /** `EErrorCode`, or a code of the application. */
  code: string;
  message?: string;
}

export class UtilHttp {
  /** The HTTP reason phrase of `code` ("Not Found" for 404). */
  static reason(code: number): string {
    return REASONS[code] ?? (code >= 500 ? "Internal Server Error" : "Error");
  }

  /** The `code` of an error that has none of its own (404 → NOT_FOUND). */
  static defaultCode(httpStatus: number): string {
    return UtilHttp.reason(httpStatus)
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_");
  }

  /**
   * The error envelope for an HTTP status [BUG-14]. `error` is a message, or
   * a code with an optional message; without a code the status decides it.
   */
  static envelope(
    httpStatus: number,
    error?: string | IErrorInfo,
    details?: IApiErrorDetail[],
  ): IApiError {
    const { code, message }: Partial<IErrorInfo> =
      typeof error === "string" ? { message: error } : (error ?? {});
    const body: IApiError = {
      error: UtilHttp.reason(httpStatus),
      code: code ?? UtilHttp.defaultCode(httpStatus),
    };
    if (message !== undefined && message !== body.error) {
      body.message = message;
    }
    if (details !== undefined) {
      body.details = details;
    }
    return body;
  }

  /**
   * An HTTP error to `throw` [BUG-14]. Give it a code when a client may
   * want to show its own text for it:
   *
   *   throw UtilHttp.fail(404);
   *   throw UtilHttp.fail(409, {
   *     code: EErrorCode.FILE_IN_USE,
   *     message: "File is in use",
   *   });
   */
  static fail(
    httpStatus: number,
    error?: string | IErrorInfo,
    details?: IApiErrorDetail[],
  ) {
    return status(httpStatus, UtilHttp.envelope(httpStatus, error, details));
  }

  /** Whether `body` is an error envelope; one built by hand may lack `code`. */
  static isEnvelope(
    body: unknown,
  ): body is Omit<IApiError, "code"> & { code?: string } {
    if (typeof body !== "object" || body === null || !("error" in body)) {
      return false;
    }
    return typeof body.error === "string";
  }
}
