import { Elysia, ElysiaCustomStatusResponse } from "elysia";
import { logger } from "../logger/logger";
import { UtilHttp, type IErrorInfo } from "@/common/utils/UtilHttp";
import { EErrorCode } from "@/common/enums/EErrorCode";
import type { IApiError } from "@/common/types/IApiError";
import { UtilRequestId } from "@/common/utils/UtilRequestId";

/** Postgres SQLSTATE → client error [BUG-14]. */
const PostgresErrorMap: Record<string, IErrorInfo & { status: number }> = {
  "23505": {
    status: 409,
    code: EErrorCode.ALREADY_EXISTS,
    message: "Resource already exists",
  },
  "23503": {
    status: 400,
    code: EErrorCode.RELATED_RECORD_MISSING,
    message: "Related record does not exist",
  },
  "22P02": {
    status: 400,
    code: EErrorCode.INVALID_VALUE,
    message: "Invalid value",
  },
  "22001": {
    status: 400,
    code: EErrorCode.VALUE_TOO_LONG,
    message: "Value too long",
  },
  "23502": {
    status: 400,
    code: EErrorCode.VALUE_REQUIRED,
    message: "Missing required value",
  },
  "40001": {
    status: 409,
    code: EErrorCode.CONCURRENT_UPDATE,
    message: "Concurrent update, retry the request",
  },
  "40P01": {
    status: 409,
    code: EErrorCode.CONCURRENT_UPDATE,
    message: "Concurrent update, retry the request",
  },
  "57014": {
    status: 503,
    code: EErrorCode.QUERY_TIMEOUT,
    message: "Query timed out",
  },
};

const getErrorCode = (e: unknown): string | undefined => {
  if (typeof e !== "object" || e === null) {
    return undefined;
  }
  if ("code" in e && typeof e.code === "string") {
    return e.code;
  }
  if ("cause" in e) {
    return getErrorCode(e.cause);
  }
  if ("error" in e) {
    return getErrorCode(e.error);
  }
  return undefined;
};

/**
 * The code of an error thrown without one. bedest-core sends some as the
 * message (PLAN_UPGRADE_REQUIRED).
 */
const codeOf = (status: number, message?: string): string =>
  Object.values<string>(EErrorCode).find((known) => known === message) ??
  UtilHttp.defaultCode(status);

/** The envelope for a `status(code, body)` whose body is not one yet. */
const fromStatusBody = (code: number, body: unknown): IApiError => {
  if (UtilHttp.isEnvelope(body)) {
    return { ...body, code: body.code ?? codeOf(code, body.message) };
  }
  if (typeof body === "string" && body.length > 0) {
    return UtilHttp.envelope(code, body);
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string"
  ) {
    return UtilHttp.envelope(code, body.message);
  }
  return UtilHttp.envelope(code);
};

/**
 * Every error leaves the API as `{ error, code, message?, details? }` [BUG-14]:
 * validation, routing, parsing, cookie and file errors, `status()` throws
 * (including bedest-core's bare ones), known Postgres errors and, last, a
 * 500 that never exposes internals.
 */
export const ErrorHandler = new Elysia({
  name: "ErrorHandler",
}).onError({ as: "global" }, ({ code, error, set, request }) => {
  // Server errors carry the request id so a report can be matched with
  // the access and error logs [FEAT-04].
  const withRequestId = (body: IApiError): IApiError => {
    const requestId = UtilRequestId.idOf(request);
    return typeof set.status === "number" && set.status >= 500 && requestId
      ? { ...body, requestId }
      : body;
  };

  switch (code) {
    case "VALIDATION":
      set.status = 400;
      return UtilHttp.envelope(
        400,
        { code: EErrorCode.VALIDATION_FAILED, message: "Validation failed" },
        error.all.map((err) => ({
          field: err.path.replace(/^\//, ""),
          message: err.summary || err.message,
        })),
      );
    case "NOT_FOUND":
      set.status = 404;
      return UtilHttp.envelope(404);
    case "PARSE":
      set.status = 400;
      return UtilHttp.envelope(400, {
        code: EErrorCode.MALFORMED_BODY,
        message: "Malformed request body",
      });
    case "INVALID_COOKIE_SIGNATURE":
      set.status = 400;
      return UtilHttp.envelope(400, {
        code: EErrorCode.INVALID_COOKIE_SIGNATURE,
        message: "Invalid cookie signature",
      });
    case "INVALID_FILE_TYPE":
      set.status = 422;
      return UtilHttp.envelope(422, {
        code: EErrorCode.FILE_TYPE_NOT_ALLOWED,
        message: error.message,
      });
    case "UNKNOWN":
    case "INTERNAL_SERVER_ERROR":
    default:
      break;
  }

  if (error instanceof ElysiaCustomStatusResponse) {
    const statusCode = Number(error.code);
    set.status = statusCode;
    return withRequestId(fromStatusBody(statusCode, error.response));
  }

  const mapped = PostgresErrorMap[getErrorCode(error) ?? ""];
  if (mapped) {
    set.status = mapped.status;
    return withRequestId(UtilHttp.envelope(mapped.status, mapped));
  }

  // pino serializes Error objects only under "err" [SEC-20].
  logger.error({ err: error }, "Internal Server Error.");

  set.status = 500;
  return withRequestId(UtilHttp.envelope(500));
});
