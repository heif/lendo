// Owner balance / cash-out rule and the promo credit guards, against a real local database
import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { cashQuote, CASH_FEE_CENTS } from '../src/lib/stripe';
import { creditLeft } from '../src/lib/credit';

const E = env as any, DAY = 86400000;
let n = 0;
async function user(over: Record<string, unknown> = {}) {
  const id = 'u_t' + (++n);
  const u = { id, phone: '+1917555' + String(1000 + n), created_at: Date.now() - 90 * DAY, ...over };
  const ks = Object.keys(u);
  await E.DB.prepare(`INSERT INTO users (${ks.join(',')}) VALUES (${ks.map(() => '?').join(',')})`).bind(...Object.values(u)).run();
  return (await E.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()) as any;
}
async function listing(owner: string) { const id = 'l_t' + (++n); await E.DB.prepare('INSERT INTO listings (id, owner_id, name, price_cents, created_at) VALUES (?,?,?,?,?)').bind(id, owner, 'Drill', 2000, Date.now()).run(); return id; }
async function rental(owner: string, customer: string, over: Record<string, unknown> = {}) {
  const r = { id: 'r_t' + (++n), listing_id: await listing(owner), owner_id: owner, renter_id: customer, start_day: '2026-11-01', end_day: '2026-11-02', days: 2, rent_cents: 4000, fee_cents: 600, total_cents: 4355, payout_cents: 3400, status: 'returned', stripe_payment_intent: 'pi_t' + n, created_at: Date.now(), updated_at: Date.now(), ...over };
  const ks = Object.keys(r);
  await E.DB.prepare(`INSERT INTO rentals (${ks.join(',')}) VALUES (${ks.map(() => '?').join(',')})`).bind(...Object.values(r)).run();
  return r;
}
let customer: any;
beforeAll(async () => { customer = await user(); });

describe('cash-out', () => {
  it('new owner (fewer than 3 back): only returned rentals are ready; picked-up rent is "on the way"', async () => {
    const o = await user();
    await rental(o.id, customer.id, { status: 'returned' });
    await rental(o.id, customer.id, { status: 'picked_up' });
    const q = await cashQuote(E, o);
    expect(q.newOwner).toBe(true); expect(q.ready).toBe(3400); expect(q.later).toBe(3400);
    expect(q.fee).toBe(0); expect(q.freeLeft).toBe(true);
  });
  it('established owner: picked-up rent is ready too', async () => {
    const o = await user();
    for (let i = 0; i < 3; i++) await rental(o.id, customer.id, { status: 'closed', paid_out: 1 });
    await rental(o.id, customer.id, { status: 'picked_up' });
    const q = await cashQuote(E, o);
    expect(q.newOwner).toBe(false); expect(q.ready).toBe(3400); expect(q.later).toBe(0);
  });
  it('an account under 30 days old counts as new even with 3 back', async () => {
    const o = await user({ created_at: Date.now() - 5 * DAY });
    for (let i = 0; i < 3; i++) await rental(o.id, customer.id, { status: 'closed', paid_out: 1 });
    expect((await cashQuote(E, o)).newOwner).toBe(true);
  });
  it('second cash-out in a quarter costs $2, unless it is $200 or more', async () => {
    const o = await user();
    await rental(o.id, customer.id);
    await E.DB.prepare('INSERT INTO cashouts (id, owner_id, cents, fee_cents, items, created_at) VALUES (?,?,?,?,?,?)').bind('co_t1', o.id, 1000, 0, 1, Date.now()).run();
    let q = await cashQuote(E, o);
    expect(q.freeLeft).toBe(false); expect(q.fee).toBe(CASH_FEE_CENTS);
    await rental(o.id, customer.id, { rent_cents: 20000, payout_cents: 17000 });
    q = await cashQuote(E, o);
    expect(q.ready).toBe(20400); expect(q.fee).toBe(0);
  });
  it('a cash-out from an earlier quarter does not use up this quarter\'s free one', async () => {
    const o = await user();
    await rental(o.id, customer.id);
    await E.DB.prepare('INSERT INTO cashouts (id, owner_id, cents, fee_cents, items, created_at) VALUES (?,?,?,?,?,?)').bind('co_t2', o.id, 1000, 0, 1, Date.now() - 200 * DAY).run();
    expect((await cashQuote(E, o)).fee).toBe(0);
  });
  it('never counts: already paid out, free rentals, canceled in time; a late cancel does count', async () => {
    const o = await user();
    await rental(o.id, customer.id, { paid_out: 1 });
    await rental(o.id, customer.id, { rent_cents: 0, payout_cents: 0, stripe_payment_intent: null });
    await rental(o.id, customer.id, { status: 'canceled' });
    expect((await cashQuote(E, o)).ready).toBe(0);
    await rental(o.id, customer.id, { status: 'canceled', late_cancel: 1, payout_cents: 1062 });
    expect((await cashQuote(E, o)).ready).toBe(1062);
  });
});

describe('promo credit', () => {
  it('unused credit is there; none without a promo', async () => {
    expect(await creditLeft(E, await user({ promo_cents: 500 }))).toBe(500);
    expect(await creditLeft(E, await user())).toBe(0); expect(await creditLeft(E, null)).toBe(0);
  });
  it('no credit on a non-fixed VoIP number', async () => { expect(await creditLeft(E, await user({ promo_cents: 500, line_type: 'nonFixedVoip' }))).toBe(0); });
  it('used once a rental with credit is held; a declined one gives it back', async () => {
    const o = await user(), c = await user({ promo_cents: 500 });
    const r = await rental(o.id, c.id, { status: 'declined', credit_cents: 500 });
    expect(await creditLeft(E, c)).toBe(500);
    await E.DB.prepare(`UPDATE rentals SET status = 'held' WHERE id = ?`).bind(r.id).run();
    expect(await creditLeft(E, c)).toBe(0);
  });
  it('a cancel in time gives the credit back; a late cancel uses it up', async () => {
    const o = await user(), c = await user({ promo_cents: 500 });
    const r = await rental(o.id, c.id, { status: 'canceled', credit_cents: 500 });
    expect(await creditLeft(E, c)).toBe(500);
    await E.DB.prepare('UPDATE rentals SET late_cancel = 1 WHERE id = ?').bind(r.id).run();
    expect(await creditLeft(E, c)).toBe(0);
  });
});
