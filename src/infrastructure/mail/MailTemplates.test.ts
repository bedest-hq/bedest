import { describe, expect, it, spyOn } from "bun:test";
import { test_env } from "@/common/tests/TestManager.test";
import EnvManager from "../env/EnvManager";
import { MailTemplates, type TMailLocale } from "./MailTemplates";

const withLocale = <T>(locale: TMailLocale, fn: () => T): T => {
  const env = spyOn(EnvManager, "get").mockReturnValue({
    ...test_env,
    MAIL_LOCALE: locale,
  });
  try {
    return fn();
  } finally {
    env.mockRestore();
  }
};

const LINK = "https://app.example.com/x#token=abc";

describe("MailTemplates", () => {
  it("writes the account e-mails in MAIL_LOCALE", () => {
    const en = withLocale("en", () =>
      MailTemplates.invitation("a@b.c", LINK, 7),
    );
    expect(en.subject).toBe("You have been invited");
    const tr = withLocale("tr", () =>
      MailTemplates.invitation("a@b.c", LINK, 7),
    );
    expect(tr.subject).toBe("Davet edildiniz");
    expect(tr.text).toContain("7 gün");
    const reset = withLocale("tr", () =>
      MailTemplates.passwordReset("a@b.c", LINK, 30),
    );
    expect(reset.subject).toBe("Şifrenizi sıfırlayın");
    expect(reset.text).toContain("30 dakika");
  });

  it("every language carries the link on its own line", () => {
    for (const locale of ["en", "tr"] as const) {
      for (const msg of [
        withLocale(locale, () => MailTemplates.invitation("a@b.c", LINK, 7)),
        withLocale(locale, () =>
          MailTemplates.passwordReset("a@b.c", LINK, 30),
        ),
      ]) {
        expect(msg.to).toBe("a@b.c");
        expect(msg.text.split("\n")).toContain(LINK);
      }
    }
  });
});
