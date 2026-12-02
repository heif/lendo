// Inbound webhooks: nothing unsigned gets in, and a repeated event is handled once
import { describe, expect, it } from 'vitest';
import { env, exports } from 'cloudflare:workers';
import { hmacHex } from '../src/lib/util';

const E = env as any, app = (exports as any).default;
const post = (path: string, body: string, headers: Record<string, string> = {}) => app.fetch(new Request('https://lendo.co' + path, { method: 'POST', body, headers }));
const count = async (kind: string, data?: string) => (await E.DB.prepare('SELECT COUNT(*) n FROM events WHERE kind = ?' + (data ? ' AND data = ?' : '')).bind(...(data ? [kind, data] : [kind])).first()).n as number;

async function stripeSig(body: string) { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${await hmacHex(E.STRIPE_WEBHOOK_SECRET, `${t}.${body}`)}`; }
async function linqHeaders(body: string, id = 'msg_1') {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Uint8Array.from(atob(E.LINQ_WEBHOOK_SECRET.replace(/^whsec_/, '')), ch => ch.charCodeAt(0));
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  return { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + btoa(String.fromCharCode(...mac)) };
}

describe('Stripe webhook', () => {
  const ev = JSON.stringify({ id: 'evt_test_1', object: 'event', type: 'customer.created', data: { object: { id: 'cus_1', object: 'customer' } } });
  it('refuses a missing or wrong signature and logs it', async () => {
    expect((await post('/webhooks/stripe', ev)).status).toBe(400);
    expect((await post('/webhooks/stripe', ev, { 'stripe-signature': 't=1,v1=' + '0'.repeat(64) })).status).toBe(400);
    expect(await count('stripe.bad_signature')).toBe(2);
    expect(await count('stripe.customer.created')).toBe(0);
  });
  it('refuses a signed body that was changed after signing', async () => {
    expect((await post('/webhooks/stripe', ev.replace('cus_1', 'cus_2'), { 'stripe-signature': await stripeSig(ev) })).status).toBe(400);
  });
  it('takes a signed event once; the same event again is skipped', async () => {
    const r1 = await post('/webhooks/stripe', ev, { 'stripe-signature': await stripeSig(ev) });
    expect(r1.status).toBe(200); expect(await r1.json()).toEqual({ received: true });
    const r2 = await post('/webhooks/stripe', ev, { 'stripe-signature': await stripeSig(ev) });
    expect(await r2.json()).toEqual({ received: true, dup: true });
    expect(await count('stripe.customer.created')).toBe(1);
    expect(await count('stripe.done', 'evt_test_1')).toBe(1);
  });
});

describe('Linq webhook', () => {
  const body = JSON.stringify({ event_id: 'le_1', event_type: 'message.delivered', data: { id: 'm1', service: 'iMessage' } });
  it('refuses unsigned and wrongly signed posts', async () => {
    expect((await post('/webhooks/linq', body)).status).toBe(401);
    expect((await post('/webhooks/linq', body, { ...(await linqHeaders(body)), 'webhook-signature': 'v1,AAAA' })).status).toBe(401);
    expect(await count('linq.event')).toBe(0);
  });
  it('refuses a stale timestamp (replay)', async () => {
    const h = await linqHeaders(body); h['webhook-timestamp'] = String(Math.floor(Date.now() / 1000) - 3600);
    expect((await post('/webhooks/linq', body, h)).status).toBe(401);
  });
  it('takes a signed event once; a repeat is dropped', async () => {
    expect((await post('/webhooks/linq', body, await linqHeaders(body))).status).toBe(200);
    const r2 = await post('/webhooks/linq', body, await linqHeaders(body));
    expect(await r2.json()).toEqual({ ok: true, dup: true });
    expect(await count('linq.event', 'le_1')).toBe(1);
    expect(await count('text.status')).toBe(1);
  });
});

describe('other doors', () => {
  it('Twilio: unsigned post refused', async () => {
    const r = await post('/webhooks/twilio', 'From=%2B19175550100&Body=YES', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(r.status).toBe(401);
  });
  it('Blooio (retired): closed in production with no secret', async () => { expect((await post('/webhooks/blooio', '{}')).status).toBe(404); });
  it('admin pages: logged out goes to login, never shows admin', async () => {
    const r = await app.fetch(new Request('https://lendo.co/admin', { redirect: 'manual' }));
    expect([302, 303, 401, 404]).toContain(r.status);
  });
});
