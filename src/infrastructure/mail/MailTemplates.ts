import EnvManager from "../env/EnvManager";
import type { TEnv } from "@/common/types/TEnv";
import type { IMailMessage } from "./interfaces/IMailProvider";

export type TMailLocale = TEnv["MAIL_LOCALE"];

interface IMailText {
  subject: string;
  lines: string[];
}

interface IMailTexts {
  passwordReset(link: string, ttlMinutes: number): IMailText;
  invitation(link: string, ttlDays: number): IMailText;
}

/** To add a language: add it to MAIL_LOCALE in VEnv, then its texts here. */
const TEXTS: Record<TMailLocale, IMailTexts> = {
  en: {
    passwordReset: (link, ttlMinutes) => ({
      subject: "Reset your password",
      lines: [
        "Someone asked to reset the password of your account.",
        "",
        `Choose a new password here (valid for ${ttlMinutes} minutes, once):`,
        link,
        "",
        "If this was not you, ignore this e-mail; your password stays the same.",
      ],
    }),
    invitation: (link, ttlDays) => ({
      subject: "You have been invited",
      lines: [
        "You have been invited to create an account.",
        "",
        `Accept the invitation here (valid for ${ttlDays} days, once):`,
        link,
        "",
        "If you did not expect this invitation, ignore this e-mail.",
      ],
    }),
  },
  tr: {
    passwordReset: (link, ttlMinutes) => ({
      subject: "Şifrenizi sıfırlayın",
      lines: [
        "Hesabınızın şifresini sıfırlamak için bir istek aldık.",
        "",
        `Yeni şifrenizi buradan belirleyin (${ttlMinutes} dakika geçerli, tek kullanımlık):`,
        link,
        "",
        "Bu isteği siz yapmadıysanız bu e-postayı dikkate almayın; şifreniz değişmez.",
      ],
    }),
    invitation: (link, ttlDays) => ({
      subject: "Davet edildiniz",
      lines: [
        "Bir hesap oluşturmanız için davet edildiniz.",
        "",
        `Daveti buradan kabul edin (${ttlDays} gün geçerli, tek kullanımlık):`,
        link,
        "",
        "Bu daveti beklemiyorsanız bu e-postayı dikkate almayın.",
      ],
    }),
  },
};

/** Plain-text e-mails of the account flows [FEAT-06], in MAIL_LOCALE. */
export class MailTemplates {
  static passwordReset(to: string, link: string, ttlMinutes: number) {
    return MailTemplates.message(
      to,
      MailTemplates.texts().passwordReset(link, ttlMinutes),
    );
  }

  static invitation(to: string, link: string, ttlDays: number) {
    return MailTemplates.message(
      to,
      MailTemplates.texts().invitation(link, ttlDays),
    );
  }

  private static texts(): IMailTexts {
    return TEXTS[EnvManager.get().MAIL_LOCALE];
  }

  private static message(to: string, text: IMailText): IMailMessage {
    return { to, subject: text.subject, text: text.lines.join("\n") };
  }
}
