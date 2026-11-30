// Email for hosted accounts, behind one interface:
//   EmailitMailer: POST https://api.emailit.com/v2/emails with the EMAILIT_API_KEY secret (the hosted beta uses this).
//   ResendMailer: POST https://api.resend.com/emails with the RESEND_API_KEY secret. From: the MAIL_FROM var.
//   MemoryMailer: keeps messages in an array (tests).
//   LogMailer:    prints them (local dev, MAILER=dev). Never in production: the links are in the log.

export interface MailMessage { to: string; subject: string; text: string }

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export const DEFAULT_MAIL_FROM = 'CarryBrain <hello@carrybrain.com>';

export class EmailitMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from = DEFAULT_MAIL_FROM, private readonly fetchImpl: typeof fetch = fetch) {}

  async send(msg: MailMessage): Promise<void> {
    const res = await this.fetchImpl('https://api.emailit.com/v2/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: msg.to, subject: msg.subject, text: msg.text, tracking: false }),
    });
    if (!res.ok) throw new Error(`Emailit answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    await res.body?.cancel();
  }
}

export class ResendMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from = DEFAULT_MAIL_FROM, private readonly fetchImpl: typeof fetch = fetch) {}

  async send(msg: MailMessage): Promise<void> {
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [msg.to], subject: msg.subject, text: msg.text }),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    await res.body?.cancel();
  }
}

export class MemoryMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  async send(msg: MailMessage): Promise<void> { this.sent.push(msg); }
}

export class LogMailer implements Mailer {
  async send(msg: MailMessage): Promise<void> {
    console.log(`carrybrain (dev mail) to ${msg.to}: ${msg.subject}\n${msg.text}`);
  }
}

/**
 * The mailer the env asks for, or null: Emailit with EMAILIT_API_KEY, else Resend with RESEND_API_KEY, the log only with MAILER=dev said explicitly.
 * null means no email can be sent, so password sign-up, resend and forgot are off (Google/GitHub still work).
 */
export function mailerFromEnv(env: Record<string, string | undefined>): Mailer | null {
  if (env.EMAILIT_API_KEY) return new EmailitMailer(env.EMAILIT_API_KEY, env.MAIL_FROM || DEFAULT_MAIL_FROM);
  if (env.RESEND_API_KEY) return new ResendMailer(env.RESEND_API_KEY, env.MAIL_FROM || DEFAULT_MAIL_FROM);
  if (env.MAILER === 'dev') return new LogMailer();
  return null;
}

/** Stands in when mailerFromEnv gave null. Never reached (the account routes send nothing then); refuses if it is. */
export const NO_MAILER: Mailer = { async send() { throw new Error('No mailer: set EMAILIT_API_KEY or RESEND_API_KEY (or MAILER=dev locally).'); } };

// ---------------------------------------------------------------- the texts (brand voice: plain, short)

export const LINK_MINUTES = 30;

export const mails = {
  verify: (link: string): Omit<MailMessage, 'to'> => ({
    subject: 'Confirm your email for CarryBrain',
    text: `Confirm your email and your brain is ready:\n\n${link}\n\nThe link works for ${LINK_MINUTES} minutes.\n\n` +
      'If you didn\'t sign up for CarryBrain, ignore this email. Nothing happens without the link.\n\nCarryBrain',
  }),
  reset: (link: string): Omit<MailMessage, 'to'> => ({
    subject: 'Reset your CarryBrain password',
    text: `Pick a new password here:\n\n${link}\n\nThe link works for ${LINK_MINUTES} minutes, once. ` +
      'Resetting signs you out everywhere else.\n\nIf you didn\'t ask for this, ignore this email. Your password stays the same.\n\nCarryBrain',
  }),
  alreadyRegistered: (signIn: string, forgot: string): Omit<MailMessage, 'to'> => ({
    subject: 'You already have a CarryBrain account',
    text: `Someone tried to sign up with this email, but you already have an account.\n\nSign in: ${signIn}\n` +
      `Forgot your password? ${forgot}\n\nIf that wasn't you, ignore this email. Nothing changed.\n\nCarryBrain`,
  }),
};
