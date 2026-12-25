import { describe, it, expect } from "bun:test";
import { ProviderS3 } from "./ProviderS3";

describe("ProviderS3 presigned uploads", () => {
  it("sign type and size, and no checksum of a body nobody has seen yet", async () => {
    const url = new URL(
      await new ProviderS3().getUploadUrl("a.jpg", "image/jpeg", 1000),
    );
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host",
    );
    expect([...url.searchParams.keys()].join()).not.toContain("checksum");
  });
});
