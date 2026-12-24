import { describe, it, expect, spyOn } from "bun:test";
import {
  S3Client,
  NoSuchKey,
  S3ServiceException,
  type GetObjectCommandOutput,
  HeadObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { test_env } from "@/common/tests/TestManager.test";
import EnvManager from "../../env/EnvManager";
import { ProviderS3 } from "./ProviderS3";

const S3_ENV = {
  ...test_env,
  S3_BUCKET: "bucket",
  S3_REGION: "eu-central-1",
  S3_ACCESS_KEY: "AKIATEST",
  S3_SECRET_KEY: "secret",
  S3_ENDPOINT: undefined,
};

const withEnv = <T>(env: typeof S3_ENV, fn: () => T): T => {
  const spy = spyOn(EnvManager, "get").mockReturnValue(env);
  try {
    return fn();
  } finally {
    spy.mockReturnValue(test_env);
  }
};

/** A real client whose network call (send) is replaced: external I/O only. */
const fakeClient = () =>
  new S3Client({
    region: "eu-central-1",
    credentials: { accessKeyId: "a", secretAccessKey: "b" },
  });

const objectBody = (text: string) => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return Object.assign(stream, {
    transformToByteArray: () =>
      Promise.reject(new Error("must not buffer the whole object")),
    transformToString: () =>
      Promise.reject(new Error("must not buffer the whole object")),
    transformToWebStream: () => stream,
  });
};

const s3Error = (name: string, httpStatusCode: number) =>
  new S3ServiceException({
    name,
    $fault: httpStatusCode >= 500 ? "server" : "client",
    $metadata: { httpStatusCode },
    message: name,
  });

const codeOf = (err: unknown) =>
  typeof err === "object" && err !== null && "code" in err ? err.code : err;

describe("BUG-18: S3 downloads stream and report errors", () => {
  it("[BUG-18] download returns the object stream with its metadata (no buffering)", async () => {
    const client = fakeClient();
    const body = objectBody("hello");
    const output: GetObjectCommandOutput = {
      $metadata: {},
      Body: body,
      ContentLength: 5,
      ContentType: "text/plain",
      ETag: '"etag-1"',
    };
    spyOn(client, "send").mockImplementation(() => Promise.resolve(output));
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    const res = await provider.download("tenant/file.txt");

    expect(res?.stream).toBe(body);
    expect(res).toMatchObject({
      contentLength: 5,
      contentType: "text/plain",
      etag: '"etag-1"',
    });
    expect(await new Response(res?.stream).text()).toBe("hello");
  });

  it("[BUG-18] NoSuchKey (or any 404) → null", async () => {
    const client = fakeClient();
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(
        new NoSuchKey({ $metadata: { httpStatusCode: 404 }, message: "gone" }),
      ),
    );
    expect(await provider.download("missing")).toBeNull();

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("NotFound", 404)),
    );
    expect(await provider.download("missing")).toBeNull();
  });

  it("[BUG-18] AccessDenied and other backend errors propagate as 502 (never a fake 404)", async () => {
    const client = fakeClient();
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("AccessDenied", 403)),
    );
    const denied = await provider.download("k").then(
      () => "no-throw",
      (e: unknown) => e,
    );
    expect(codeOf(denied)).toBe(502);

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(new Error("socket hang up")),
    );
    const network = await provider.download("k").then(
      () => "no-throw",
      (e: unknown) => e,
    );
    expect(codeOf(network)).toBe(502);
  });

  it("[BUG-18] path-style addressing is off by default and on with S3_FORCE_PATH_STYLE=true", async () => {
    const virtual = withEnv(
      { ...S3_ENV, S3_FORCE_PATH_STYLE: false },
      () => new ProviderS3(),
    );
    const pathStyle = withEnv(
      { ...S3_ENV, S3_FORCE_PATH_STYLE: true },
      () => new ProviderS3(),
    );

    // Presigning is local (no network) and shows the addressing style.
    const virtualUrl = new URL(await virtual.getDownloadUrl("a/b.png"));
    const pathUrl = new URL(await pathStyle.getDownloadUrl("a/b.png"));

    expect(virtualUrl.hostname).toBe("bucket.s3.eu-central-1.amazonaws.com");
    expect(virtualUrl.pathname).toBe("/a/b.png");
    expect(pathUrl.hostname).toBe("s3.eu-central-1.amazonaws.com");
    expect(pathUrl.pathname).toBe("/bucket/a/b.png");
  });
});

describe("FEAT-12: S3 HEAD for upload finalization", () => {
  it("[FEAT-12] head sends HeadObject and returns size and type", async () => {
    const client = fakeClient();
    const output: HeadObjectCommandOutput = {
      $metadata: {},
      ContentLength: 4,
      ContentType: "image/png",
    };
    const send = spyOn(client, "send").mockImplementation(() =>
      Promise.resolve(output),
    );
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    expect(await provider.head("t/a.png")).toEqual({
      contentLength: 4,
      contentType: "image/png",
    });
    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(HeadObjectCommand);
    expect(command?.input).toEqual({ Bucket: "bucket", Key: "t/a.png" });
  });

  it("[FEAT-12] a missing object is null; other errors are 502", async () => {
    const client = fakeClient();
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("NotFound", 404)),
    );
    expect(await provider.head("missing")).toBeNull();

    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("AccessDenied", 403)),
    );
    const denied = await provider.head("k").then(
      () => "no-throw",
      (e: unknown) => e,
    );
    expect(codeOf(denied)).toBe(502);
  });
});

describe("ProviderS3 writes", () => {
  const sent = (client: S3Client) => {
    const commands: unknown[] = [];
    spyOn(client, "send").mockImplementation((command) => {
      commands.push(command);
      return Promise.resolve({ $metadata: {} });
    });
    return commands;
  };

  it("[BUG-18] upload puts the object with its content type; delete removes it; healthCheck heads the bucket", async () => {
    const client = fakeClient();
    const commands = sent(client);
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    await provider.upload(
      "t/a.png",
      new Uint8Array([1, 2, 3]).buffer,
      "image/png",
    );
    await provider.delete("t/a.png");
    await provider.healthCheck();

    const [put, del, head] = commands;
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put instanceof PutObjectCommand ? put.input : null).toMatchObject({
      Bucket: "bucket",
      Key: "t/a.png",
      ContentType: "image/png",
    });
    expect(
      put instanceof PutObjectCommand && Buffer.isBuffer(put.input.Body),
    ).toBe(true);
    expect(del).toBeInstanceOf(DeleteObjectCommand);
    expect(head).toBeInstanceOf(HeadBucketCommand);
  });

  it("[BUG-03] upload and delete failures propagate (the caller keeps or removes rows)", async () => {
    const client = fakeClient();
    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("InternalError", 500)),
    );
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    const up = await provider
      .upload("k", new Uint8Array([1]).buffer, "image/png")
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(String(up)).toContain("S3 storage upload failed");
    const del = await provider.delete("k").then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(del)).toContain("S3 storage delete failed");
  });
});

describe("S3 ranges", () => {
  it("asks for the part and reports what S3 returned", async () => {
    const client = fakeClient();
    const output: GetObjectCommandOutput = {
      $metadata: { httpStatusCode: 206 },
      Body: objectBody("ell"),
      ContentLength: 3,
      ContentRange: "bytes 1-3/5",
    };
    const send = spyOn(client, "send").mockImplementation(() =>
      Promise.resolve(output),
    );
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));

    const res = await provider.download("k", { start: 1, end: 3 });
    expect(send.mock.calls[0]?.[0].input).toMatchObject({ Range: "bytes=1-3" });
    expect(res).toMatchObject({
      contentLength: 3,
      range: { start: 1, end: 3, size: 5 },
    });
  });

  it("a range S3 cannot satisfy is a 416, not a backend error", async () => {
    const client = fakeClient();
    const provider = withEnv(S3_ENV, () => new ProviderS3({ client }));
    spyOn(client, "send").mockImplementation(() =>
      Promise.reject(s3Error("InvalidRange", 416)),
    );
    const err = await provider.download("k", { start: 9, end: 9 }).then(
      () => "no-throw",
      (e: unknown) => e,
    );
    expect(codeOf(err)).toBe(416);
  });
});
