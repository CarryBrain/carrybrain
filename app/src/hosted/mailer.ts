// Email for hosted accounts, behind one interface:
//   EmailitMailer: POST https://api.emailit.com/v2/emails with the EMAILIT_API_KEY secret (the hosted beta uses this).
//   ResendMailer: POST https://api.resend.com/emails with the RESEND_API_KEY secret. From: the MAIL_FROM var.
//   MemoryMailer: keeps messages in an array (tests).
//   LogMailer:    prints them (local dev, MAILER=dev). Never in production: the links are in the log.

/** text is always sent; html (the branded version, round-9 design A) goes with it as multipart when set. */
export interface MailMessage { to: string; subject: string; text: string; html?: string }

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

/**
 * The global fetch, called on its own. Workers throws "Illegal invocation" when fetch is called as a method of another
 * object (this.fetchImpl(...) with fetchImpl = fetch); Node doesn't, so only production showed it.
 */
const callFetch: typeof fetch = (...a) => fetch(...a);

export const DEFAULT_MAIL_FROM = 'CarryBrain <hello@carrybrain.com>';

export class EmailitMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from = DEFAULT_MAIL_FROM, private readonly fetchImpl: typeof fetch = callFetch) {}

  async send(msg: MailMessage): Promise<void> {
    const res = await this.fetchImpl('https://api.emailit.com/v2/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: msg.to, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}), tracking: false }),
    });
    if (!res.ok) throw new Error(`Emailit answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    await res.body?.cancel();
  }
}

export class ResendMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from = DEFAULT_MAIL_FROM, private readonly fetchImpl: typeof fetch = callFetch) {}

  async send(msg: MailMessage): Promise<void> {
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [msg.to], subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) }),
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

// The branded HTML (product/sketches/round-9, design A: mark + wordmark top left, one orange button, plain footer).
// Tables and inline styles only, so Gmail, Outlook and Apple Mail draw it the same. No tracking pixel, no remote fonts.
// The one image is the mark, served by the app itself (web/email/carrybrain-mark.png) from the link's own origin.

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

interface EmailParts { preheader: string; heading: string; intro: string; button: { label: string; url: string }; note?: string; extra?: string; footer: string }

/** extra is trusted HTML built here (already escaped); every other field is plain text. */
export function brandedHtml(p: EmailParts): string {
  let origin = '';
  try { origin = new URL(p.button.url).origin; } catch { /* no logo then */ }
  const mark = origin
    ? `<img src="${esc(origin)}/email/carrybrain-mark.png" width="37" height="40" alt="" style="display:block;border:0;outline:none;width:37px;height:40px">`
    : '';
  const url = esc(p.button.url);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(p.heading)}</title></head>` +
    `<body style="margin:0;padding:0;background:#ffffff;">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(p.preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;"><tr><td style="padding:32px 24px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:${FONT};">` +
    `<tr><td style="padding:0 0 32px 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    (mark ? `<td style="padding:0 10px 0 0;vertical-align:middle;">${mark}</td>` : '') +
    `<td style="vertical-align:middle;font-family:${FONT};font-size:22px;font-weight:800;letter-spacing:-0.5px;color:#2B2622;">CarryBrain</td>` +
    `</tr></table></td></tr>` +
    `<tr><td style="font-family:${FONT};font-size:30px;line-height:1.15;font-weight:800;letter-spacing:-0.5px;color:#1F1D1B;padding:0 0 16px 0;">${esc(p.heading)}</td></tr>` +
    `<tr><td style="font-family:${FONT};font-size:16px;line-height:1.55;color:#3D3833;padding:0 0 28px 0;">${esc(p.intro)}</td></tr>` +
    `<tr><td style="padding:0 0 24px 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td bgcolor="#FF7A2F" style="border-radius:10px;background:#FF7A2F;">` +
    `<a href="${url}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">${esc(p.button.label)}</a>` +
    `</td></tr></table></td></tr>` +
    (p.note ? `<tr><td style="font-family:${FONT};font-size:14px;line-height:1.5;color:#6B645D;padding:0 0 8px 0;">${esc(p.note)}</td></tr>` : '') +
    (p.extra ? `<tr><td style="font-family:${FONT};font-size:14px;line-height:1.5;color:#6B645D;padding:0 0 8px 0;">${p.extra}</td></tr>` : '') +
    `<tr><td style="font-family:${FONT};font-size:14px;line-height:1.5;color:#6B645D;padding:0 0 28px 0;word-break:break-all;">` +
    `Button not working? Paste this link: <a href="${url}" target="_blank" style="color:#6B645D;text-decoration:underline;">${url}</a></td></tr>` +
    `<tr><td style="border-top:1px solid #E8E4DF;padding:20px 0 0 0;font-family:${FONT};font-size:13px;line-height:1.55;color:#8A837C;">` +
    `${esc(p.footer)}<br>CarryBrain · <a href="https://carrybrain.com" target="_blank" style="color:#8A837C;text-decoration:none;">carrybrain.com</a></td></tr>` +
    `</table></td></tr></table></body></html>`;
}

export const mails = {
  verify: (link: string): Omit<MailMessage, 'to'> => ({
    subject: 'Confirm your email for CarryBrain',
    text: `Confirm your email and your brain is ready:\n\n${link}\n\nThe link works for ${LINK_MINUTES} minutes.\n\n` +
      'If you didn\'t sign up for CarryBrain, ignore this email. Nothing happens without the link.\n\nCarryBrain',
    html: brandedHtml({
      preheader: 'One click and your brain is ready.', heading: 'Confirm your email', intro: 'Confirm your email and your brain is ready.',
      button: { label: 'Confirm email', url: link }, note: `The link works for ${LINK_MINUTES} minutes.`,
      footer: 'If you didn\'t sign up for CarryBrain, ignore this email. Nothing happens without the link.',
    }),
  }),
  reset: (link: string): Omit<MailMessage, 'to'> => ({
    subject: 'Reset your CarryBrain password',
    text: `Pick a new password here:\n\n${link}\n\nThe link works for ${LINK_MINUTES} minutes, once. ` +
      'Resetting signs you out everywhere else.\n\nIf you didn\'t ask for this, ignore this email. Your password stays the same.\n\nCarryBrain',
    html: brandedHtml({
      preheader: 'Pick a new password for CarryBrain.', heading: 'Reset your password', intro: 'Pick a new password with the button below. Resetting signs you out everywhere else.',
      button: { label: 'Pick a new password', url: link }, note: `The link works for ${LINK_MINUTES} minutes, once.`,
      footer: 'If you didn\'t ask for this, ignore this email. Your password stays the same.',
    }),
  }),
  alreadyRegistered: (signIn: string, forgot: string): Omit<MailMessage, 'to'> => ({
    subject: 'You already have a CarryBrain account',
    text: `Someone tried to sign up with this email, but you already have an account.\n\nSign in: ${signIn}\n` +
      `Forgot your password? ${forgot}\n\nIf that wasn't you, ignore this email. Nothing changed.\n\nCarryBrain`,
    html: brandedHtml({
      preheader: 'Sign in instead.', heading: 'You already have an account', intro: 'Someone tried to sign up with this email, but you already have a CarryBrain account.',
      button: { label: 'Sign in', url: signIn },
      extra: `Forgot your password? <a href="${esc(forgot)}" target="_blank" style="color:#6B645D;text-decoration:underline;">Reset it</a>`,
      footer: 'If that wasn\'t you, ignore this email. Nothing changed.',
    }),
  }),
};
