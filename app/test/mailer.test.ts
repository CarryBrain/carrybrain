import { describe, expect, it } from 'vitest';
import { EmailitMailer, ResendMailer, LogMailer, mailerFromEnv } from '../src/hosted/mailer.js';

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
});
