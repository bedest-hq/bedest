import { describe, it, expect } from "bun:test";
import { EnvManager } from "./EnvManager";

const validRaw = (): Record<string, string | undefined> => ({
  NODE_ENV: "development",
  DATABASE_HOST: "localhost",
  DATABASE_PORT: "5432",
  DATABASE_NAME: "bedest",
  DATABASE_USER: "bedest",
  DATABASE_PASSWORD: "bedest",
  SECRET_KEY: "a-very-long-access-secret-key-for-tests-0001",
  REFRESH_KEY: "a-very-long-refresh-secret-key-for-tests-0002",
  PORT: "3000",
  // Required since FEAT-06.
  MAIL_PROVIDER: "console",
  APP_PUBLIC_URL: "http://localhost:5173",
});

/** A complete SMTP mailer: production refuses the console one [FEAT-06]. */
const SMTP_RAW = {
  MAIL_PROVIDER: "smtp",
  SMTP_HOST: "smtp.example.com",
  SMTP_PORT: "587",
  SMTP_USER: "mailer",
  SMTP_PASSWORD: "mailer-password",
  MAIL_FROM: "Bedest <no-reply@example.com>",
};

describe("EnvManager", () => {
  it("[SEC-02] a valid raw env record is accepted and injected values are used", () => {
    const env = new EnvManager().init(validRaw());
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe(3000);
  });

  it("[SEC-02] missing NODE_ENV throws a clear error instead of defaulting to development", () => {
    const raw = validRaw();
    delete raw.NODE_ENV;
    expect(() => new EnvManager().init(raw)).toThrow(/NODE_ENV/);
  });

  it("[SEC-02] production without CORS_ORIGINS throws", () => {
    const raw = { ...validRaw(), NODE_ENV: "production" };
    expect(() => new EnvManager().init(raw)).toThrow(/CORS_ORIGINS/);
  });

  it("[SEC-02] production with a wildcard in CORS_ORIGINS throws", () => {
    const raw = {
      ...validRaw(),
      NODE_ENV: "production",
      CORS_ORIGINS: "https://app.example.com,*",
    };
    expect(() => new EnvManager().init(raw)).toThrow(/CORS_ORIGINS/);
  });

  it("[SEC-02] production with an explicit CORS_ORIGINS list is accepted", () => {
    const raw = {
      ...validRaw(),
      NODE_ENV: "production",
      CORS_ORIGINS: "https://app.example.com, https://admin.example.com",
      ...SMTP_RAW,
    };
    const env = new EnvManager().init(raw);
    expect(env.NODE_ENV).toBe("production");
  });
});

describe("EnvManager (SEC-16)", () => {
  const messageOf = (raw: Record<string, string | undefined>) => {
    try {
      new EnvManager().init(raw);
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  it("[SEC-16] string values of numeric and boolean variables are coerced", () => {
    const env = new EnvManager().init({
      ...validRaw(),
      DATABASE_PORT: "6543",
      RATE_LIMIT_LOGIN_PER_MIN: "7",
      DATABASE_SSL_MODE: "verify-full",
      ENABLE_API_DOCS: "true",
    });
    expect(env.DATABASE_PORT).toBe(6543);
    expect(env.RATE_LIMIT_LOGIN_PER_MIN).toBe(7);
    expect(env.DATABASE_SSL_MODE).toBe("verify-full");
    expect(env.ENABLE_API_DOCS).toBe(true);
  });

  it("[SEC-16] two simultaneous errors are both reported in one message", () => {
    const raw = validRaw();
    delete raw.DATABASE_HOST;
    raw.PORT = "not-a-number";
    const message = messageOf(raw);
    expect(message).toContain("DATABASE_HOST");
    expect(message).toContain("PORT");
  });

  it("[SEC-16] identical SECRET_KEY and REFRESH_KEY are rejected", () => {
    const same = "x".repeat(40);
    expect(
      messageOf({ ...validRaw(), SECRET_KEY: same, REFRESH_KEY: same }),
    ).toContain("must differ");
  });

  it("[SEC-16] a secret shorter than 32 characters is rejected", () => {
    expect(messageOf({ ...validRaw(), SECRET_KEY: "short-secret" })).toContain(
      "SECRET_KEY",
    );
  });

  it("[SEC-16] .env.example placeholder values are rejected in production", async () => {
    const example = await Bun.file(".env.example").text();
    const placeholder = (name: string) =>
      example
        .split(/\r?\n/)
        .find((line) => line.startsWith(`${name}=`))
        ?.slice(name.length + 1) ?? "";
    const message = messageOf({
      ...validRaw(),
      NODE_ENV: "production",
      CORS_ORIGINS: "https://app.example.com",
      SECRET_KEY: placeholder("SECRET_KEY"),
      REFRESH_KEY: placeholder("REFRESH_KEY"),
    });
    expect(message).toContain("placeholder");
    expect(message).toContain("SECRET_KEY");
    expect(message).toContain("REFRESH_KEY");
  });
});

describe("EnvManager (SEC-18)", () => {
  it("[SEC-18] MAX_REQUEST_BODY_BYTES must leave room for STORAGE_MAX_BYTES uploads", () => {
    expect(() =>
      new EnvManager().init({
        ...validRaw(),
        STORAGE_MAX_BYTES: String(10 * 1024 * 1024),
        MAX_REQUEST_BODY_BYTES: String(10 * 1024 * 1024),
      }),
    ).toThrow(/MAX_REQUEST_BODY_BYTES/);
  });

  it("STORAGE_PRESIGN_MAX_BYTES is optional and not tied to the body limit", () => {
    const presignMax = (value?: number) =>
      new EnvManager().init({
        ...validRaw(),
        STORAGE_PRESIGN_MAX_BYTES: value === undefined ? undefined : `${value}`,
      }).STORAGE_PRESIGN_MAX_BYTES;
    expect(presignMax()).toBeUndefined();
    // storage_files.size is int4: a larger limit would end in a 500.
    expect(presignMax(2_147_483_647)).toBe(2_147_483_647);
    expect(() => presignMax(2_147_483_648)).toThrow(
      /STORAGE_PRESIGN_MAX_BYTES/,
    );
  });
});

describe("EnvManager (FEAT-06)", () => {
  const messageOf = (raw: Record<string, string | undefined>) => {
    try {
      new EnvManager().init(raw);
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  it("[FEAT-06] MAIL_PROVIDER and APP_PUBLIC_URL are required", () => {
    const raw = validRaw();
    delete raw.MAIL_PROVIDER;
    delete raw.APP_PUBLIC_URL;
    const message = messageOf(raw);
    expect(message).toContain("[MAIL_PROVIDER]");
    expect(message).toContain("[APP_PUBLIC_URL]");
  });

  it("[FEAT-06] the console mailer is refused in production", () => {
    expect(
      messageOf({
        ...validRaw(),
        NODE_ENV: "production",
        CORS_ORIGINS: "https://app.example.com",
      }),
    ).toContain("[MAIL_PROVIDER] console delivers nothing");
  });

  it("[FEAT-06] smtp requires every SMTP variable and MAIL_FROM", () => {
    const message = messageOf({ ...validRaw(), MAIL_PROVIDER: "smtp" });
    for (const name of [
      "SMTP_HOST",
      "SMTP_PORT",
      "SMTP_USER",
      "SMTP_PASSWORD",
      "MAIL_FROM",
    ]) {
      expect(message).toContain(
        `[${name}] is required when MAIL_PROVIDER=smtp`,
      );
    }
  });

  it("[FEAT-06] a complete smtp configuration is accepted and coerced", () => {
    const env = new EnvManager().init({
      ...validRaw(),
      ...SMTP_RAW,
      SMTP_SECURE: "true",
    });
    expect(env.MAIL_PROVIDER).toBe("smtp");
    expect(env.SMTP_PORT).toBe(587);
    expect(env.SMTP_SECURE).toBe(true);
  });

  it("[FEAT-06] APP_PUBLIC_URL must be an http(s) URL without query or fragment", () => {
    for (const bad of [
      "not a url",
      "ftp://example.com",
      "https://app.example.com/?x=1",
      "https://app.example.com/#a",
    ]) {
      expect(messageOf({ ...validRaw(), APP_PUBLIC_URL: bad })).toContain(
        "[APP_PUBLIC_URL]",
      );
    }
    expect(
      messageOf({
        ...validRaw(),
        APP_PUBLIC_URL: "https://app.example.com/base/",
      }),
    ).toBe("");
  });
});
