// Who a reply is for (Scott 12/11): a reply right after the other person's words goes to THAT rental's chat,
// never to whichever of their rentals changed last, and never gets the help text
import { describe, expect, it } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const E = env as any, app = (exports as any).default;
async function linqText(from: string, text: string, id: string) {
  const body = JSON.stringify({ event_id: id, event_type: 'message.received', data: { id, direction: 'inbound', service: 'iMessage', sender_handle: { handle: from }, parts: [{ type: 'text', value: text }] } });
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Uint8Array.from(atob(E.LINQ_WEBHOOK_SECRET.replace(/^whsec_/, '')), ch => ch.charCodeAt(0));
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  return app.fetch(new Request('https://lendo.co/webhooks/linq', { method: 'POST', body, headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + btoa(String.fromCharCode(...mac)) } }));
}

describe('reply after the other person wrote', () => {
  it('goes to the chat they wrote in, not the newest rental', async () => {
    const t = Date.now(), DB = E.DB;
    await DB.prepare(`INSERT INTO users (id, phone, name, texts, replied, created_at) VALUES ('u_own','+19175550101','Owen Owner',1,1,?), ('u_cus','+19175550102','Cara Customer',1,1,?)`).bind(t, t).run();
    await DB.prepare(`INSERT INTO listings (id, owner_id, name, price_cents, created_at) VALUES ('l_sun','u_own','Ray-Ban sunglasses',500,?), ('l_drl','u_own','Drill',1000,?)`).bind(t, t).run();
    const rent = `INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, status, created_at, updated_at) VALUES (?,?,'u_own','u_cus','2026-12-12','2026-12-12',1,500,75,545,'confirmed',?,?)`;
    await DB.prepare(rent).bind('r_sun', 'l_sun', t - 60000, t - 60000).run();
    await DB.prepare(rent).bind('r_drl', 'l_drl', t, t).run(); /* changed last: the old guess */
    await DB.prepare(`INSERT INTO messages (id, rental_id, sender_id, body, via, created_at) VALUES ('m1','r_sun','u_own','How’s 1:40pm at village taverna','web',?)`).bind(t - 5000).run();
    await DB.prepare(`INSERT INTO outbound_texts (id, user_id, body, category, rental_id, created_at) VALUES ('o1','u_cus','Owen: How’s 1:40pm at village taverna','chat','r_sun',?)`).bind(t - 5000).run();
    expect((await linqText('+19175550102', 'For sunglasses ok', 'rr_1')).status).toBe(200);
    const got = await DB.prepare(`SELECT rental_id FROM messages WHERE sender_id = 'u_cus' AND body = 'For sunglasses ok'`).all();
    expect(got.results.map((x: any) => x.rental_id)).toEqual(['r_sun']);
    const help = await DB.prepare(`SELECT COUNT(*) n FROM outbound_texts WHERE user_id = 'u_cus' AND body LIKE '%need a ladder%'`).first();
    expect(help.n).toBe(0);
  });
});
