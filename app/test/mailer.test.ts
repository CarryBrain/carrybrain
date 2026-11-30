import { describe, expect, it } from 'vitest';
import { EmailitMailer, ResendMailer, LogMailer, mailerFromEnv, mails, brandedHtml } from '../src/hosted/mailer.js';

describe('mailer', () => {
  it('Emailit: one POST to the v2 send endpoint with a Bearer key, text only, no tracking', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{"object":"email"}', { status: 200 }); }) as unknown as typeof fetch;
    await new EmailitMailer('em_key', 'CarryBrain <hello@carrybrain.com>', fake).send({ to: 'a@example.com', subject: 'Hi', text: 'Body' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.emailit.com/v2/emails');
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer em_key');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ from: 'CarryBrain <hello@carrybrain.com>', to: 'a@example.com', subject: 'Hi', text: 'Body', tracking: false });
  });

  it('Emailit: an error answer throws with the status (the key is never in the message)', async () => {
    const fake = (async () => new Response('{"error":"Domain not authorized"}', { status: 403 })) as unknown as typeof fetch;
    const err = await new EmailitMailer('em_secret', undefined, fake).send({ to: 'a@example.com', subject: 'x', text: 'y' }).catch((e: Error) => e);
    expect(String(err)).toContain('Emailit answered 403');
    expect(String(err)).not.toContain('em_secret');
  });

  it('mailerFromEnv: Emailit first, then Resend, the log only with MAILER=dev, else none', () => {
    expect(mailerFromEnv({ EMAILIT_API_KEY: 'e', RESEND_API_KEY: 'r' })).toBeInstanceOf(EmailitMailer);
    expect(mailerFromEnv({ RESEND_API_KEY: 'r' })).toBeInstanceOf(ResendMailer);
    expect(mailerFromEnv({ MAILER: 'dev' })).toBeInstanceOf(LogMailer);
    expect(mailerFromEnv({})).toBeNull();
  });

  it('Emailit: sends the branded html with the text when the message has it', async () => {
    let body: any;
    const fake = (async (_u: string, init: RequestInit) => { body = JSON.parse(init.body as string); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const m = mails.verify('https://app.carrybrain.com/#/verify/abc');
    await new EmailitMailer('k', undefined, fake).send({ to: 'a@example.com', ...m });
    expect(body.text).toContain('https://app.carrybrain.com/#/verify/abc');
    expect(body.html).toContain('href="https://app.carrybrain.com/#/verify/abc"');
    expect(body.tracking).toBe(false);
  });

  it('every email has text and branded html with the button link, the fallback link and the mark from the link origin', () => {
    const all = [
      mails.verify('https://brain.example.org/#/verify/t1'),
      mails.reset('https://brain.example.org/#/reset/t2'),
      mails.alreadyRegistered('https://brain.example.org/#/signin', 'https://brain.example.org/#/forgot'),
    ];
    for (const m of all) {
      expect(m.text.length).toBeGreaterThan(20);
      expect(m.html).toContain('src="https://brain.example.org/email/carrybrain-mark.png"');
      expect(m.html).toContain('Button not working? Paste this link:');
      expect(m.html).toContain('#FF7A2F');
      expect(m.html).not.toMatch(/<script|<img[^>]+(track|pixel)/i);
    }
    expect(all[0].html).toContain('>Confirm email</a>');
    expect(all[1].html).toContain('>Pick a new password</a>');
    expect(all[2].html).toContain('href="https://brain.example.org/#/forgot"');
  });

  it('brandedHtml escapes every text field and the link', () => {
    const h = brandedHtml({ preheader: '<p>', heading: '<b>x</b>', intro: '"&', button: { label: '<i>', url: 'https://x.example/#/a"><script>' }, footer: "it's" });
    expect(h).not.toContain('<script>');
    expect(h).not.toContain('<b>x</b>');
    expect(h).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(h).toContain('&quot;&gt;&lt;script&gt;');
  });

  it('the default fetch is called on its own, not as a method (Workers throws "Illegal invocation" otherwise)', async () => {
    const real = globalThis.fetch;
    let self: unknown = 'unset';
    globalThis.fetch = (function (this: unknown) { self = this; return Promise.resolve(new Response('{}', { status: 200 })); }) as unknown as typeof fetch;
    try {
      await new EmailitMailer('k').send({ to: 'a@example.com', subject: 's', text: 't' });
      await new ResendMailer('k').send({ to: 'a@example.com', subject: 's', text: 't' });
    } finally { globalThis.fetch = real; }
    expect(self === undefined || self === globalThis).toBe(true);
  });
});
