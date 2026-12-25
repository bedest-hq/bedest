import { describe, it, expect } from "bun:test";
import { EErrorCode } from "@/common/enums/EErrorCode";
import { UtilHttp } from "./UtilHttp";

describe("UtilHttp: error codes", () => {
  it("an error without a code gets the reason phrase of its status", () => {
    const expected: [number, EErrorCode][] = [
      [400, EErrorCode.BAD_REQUEST],
      [401, EErrorCode.UNAUTHORIZED],
      [402, EErrorCode.PAYMENT_REQUIRED],
      [403, EErrorCode.FORBIDDEN],
      [404, EErrorCode.NOT_FOUND],
      [409, EErrorCode.CONFLICT],
      [413, EErrorCode.PAYLOAD_TOO_LARGE],
      [416, EErrorCode.RANGE_NOT_SATISFIABLE],
      [422, EErrorCode.UNPROCESSABLE_CONTENT],
      [429, EErrorCode.TOO_MANY_REQUESTS],
      [500, EErrorCode.INTERNAL_SERVER_ERROR],
      [501, EErrorCode.NOT_IMPLEMENTED],
      [502, EErrorCode.BAD_GATEWAY],
      [503, EErrorCode.SERVICE_UNAVAILABLE],
    ];
    for (const [httpStatus, code] of expected) {
      expect(UtilHttp.envelope(httpStatus).code).toBe(code);
    }
  });

  it("a plain message keeps working and gets the code of the status", () => {
    expect(UtilHttp.envelope(409, "Slot is taken")).toEqual({
      error: "Conflict",
      code: "CONFLICT",
      message: "Slot is taken",
    });
  });

  it("applications can use codes of their own, with or without a message", () => {
    expect(UtilHttp.fail(409, { code: "SLOT_TAKEN" }).response).toEqual({
      error: "Conflict",
      code: "SLOT_TAKEN",
    });
    const details = [{ field: "slot", message: "taken" }];
    expect(
      UtilHttp.fail(409, { code: "SLOT_TAKEN", message: "Taken" }, details)
        .response,
    ).toEqual({
      error: "Conflict",
      code: "SLOT_TAKEN",
      message: "Taken",
      details,
    });
  });

  it("every code equals its name, so that the two cannot drift apart", () => {
    for (const [name, value] of Object.entries(EErrorCode)) {
      expect<string>(value).toBe(name);
    }
  });
});
