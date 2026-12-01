// Stripe: renter pays by card at request time (authorization hold, manual capture).
// Owner replies YES → capture. Owner declines / 24h timeout → cancel (hold released).
// Owners connect a Stripe Express account for payouts; captured rent is transferred to it.
import Stripe from 'stripe';
import { logErr, logEvent } from './log';
import type { Claim, Env, Listing, Rental, User } from './env';
import { money } from './util';
import { payoutOf, taxLabel } from './money';
import { selfMigrate } from './migrate';

export function stripe(env: Env): Stripe | null {
  if (!env.STRIPE_SECRET_KEY) return null;
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
}

export async function createCheckout(env: Env, rental: Rental, listing: Listing, renter: User): Promise<string | null> {
  const s = stripe(env);
  if (!s) return null; // dev mode → caller fakes a hold
  // promo credit: a one-off coupon on this session (Lendo absorbs it; the owner's payout is unchanged). Customer sees rent + sales tax − credit; Lendo's fee is on the owner's side
  const coupon = rental.credit_cents > 0 ? await s.coupons.create({ amount_off: rental.credit_cents, currency: 'usd', duration: 'once', name: 'Lendo credit', max_redemptions: 1 }) : null;
  const session = await s.checkout.sessions.create({
    ...(coupon ? { discounts: [{ coupon: coupon.id }] } : {}),
    mode: 'payment',
    customer_email: undefined,
    client_reference_id: rental.id,
    line_items: [
      { quantity: 1, price_data: { currency: 'usd', unit_amount: rental.rent_cents, product_data: { name: `${listing.name} · ${rental.days} day${rental.days === 1 ? '' : 's'}` } } },
      ...((rental.tax_cents || 0) > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: rental.tax_cents, product_data: { name: taxLabel(rental.tax_rate) } } }] : []),
    ],
    /* every rental has a deposit hold at pickup (the item's value): it needs the card again later, off-session → save it to a Stripe customer now.
       The customer sees and accepts the hold and how problems are decided before paying (also the record for a bank dispute) */
    customer_creation: 'always' as const,
    ...((rental.deposit_cents || 0) > 0 ? { custom_text: { submit: { message: `At pickup a ${money(rental.deposit_cents!)} card hold (like a hotel check-in, not a charge) goes on this card for the item's value, released after return. If there's a problem, Lendo's AI decides what's owed from the photos and what you each say, up to the hold` } } } : {}),
    payment_intent_data: {
      setup_future_usage: 'off_session' as const,
      capture_method: 'manual',
      metadata: { rental_id: rental.id, listing_id: listing.id, renter_id: renter.id },
      description: `Lendo rental ${rental.id}`,
    },
    metadata: { rental_id: rental.id },
    success_url: `${env.APP_URL}/r/${rental.id}?paid=1`,
    cancel_url: `${env.APP_URL}/i/${listing.id}?canceled=1`,
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
  });
  await logEvent(env.DB, 'money.checkout', { rental: rental.id, user: renter.id, listing: listing.id, cents: rental.total_cents, data: { session: session.id, rent: rental.rent_cents, tax: rental.tax_cents, credit: rental.credit_cents } });
  return session.url;
}

// Owner said YES: charge what's due now (total_cents already reflects any discount and promo credit).
// Under Stripe's 50¢ minimum (free / near-free) → release the hold instead; Lendo covers the difference.
export async function captureRental(env: Env, rental: Rental): Promise<'captured' | 'released' | 'none'> {
  const s = stripe(env);
  if (!s || !rental.stripe_payment_intent) return 'none';
  /* already paid as part of one charge for several items (chargeTogether): nothing to capture, and never cancel that shared charge */
  if (rental.combo_pi && rental.combo_pi === rental.stripe_payment_intent) { await logEvent(env.DB, 'money.capture', { rental: rental.id, cents: rental.total_cents, data: { pi: rental.combo_pi, combo: true, tax: rental.tax_cents, fee: rental.fee_cents } }); return 'captured'; }
  if (rental.total_cents < 50) { await s.paymentIntents.cancel(rental.stripe_payment_intent); await logEvent(env.DB, 'money.release', { rental: rental.id, cents: 0, data: { pi: rental.stripe_payment_intent, why: 'under 50c' } }); return 'released'; }
  // look first: already captured (e.g. a retried YES) counts as captured; never ask for more than the hold
  const pi = await s.paymentIntents.retrieve(rental.stripe_payment_intent);
  if (pi.status === 'succeeded') { await logEvent(env.DB, 'money.capture', { rental: rental.id, cents: pi.amount_received, data: { pi: pi.id, already: true } }); return 'captured'; }
  if (pi.status !== 'requires_capture') throw new Error(`payment ${pi.id} is ${pi.status}, can't capture (hold ${pi.amount}, want ${rental.total_cents})`);
  const amt = Math.min(rental.total_cents, pi.amount_capturable);
  await s.paymentIntents.capture(pi.id, { amount_to_capture: amt });
  await logEvent(env.DB, 'money.capture', { rental: rental.id, cents: amt, data: { pi: pi.id, tax: rental.tax_cents, fee: rental.fee_cents, hold: pi.amount_capturable, wanted: rental.total_cents } });
  return 'captured';
}

/* Owner transfers are tied to the customer's charge (source_transaction), 12/1: without it a transfer needs Lendo's AVAILABLE
   balance, and card money sits pending ~2 days → "insufficient available funds" at pickup. With it, Stripe sends the transfer
   now and it lands when that charge's money settles. Keys end in _src: earlier keys may hold the cached insufficient-funds error. */
async function chargeOf(s: Stripe, pi: string | null | undefined): Promise<{ id: string; room: number } | null> {
  if (!pi) return null;
  try {
    const p = await s.paymentIntents.retrieve(pi, { expand: ['latest_charge'] });
    const ch = p.latest_charge as Stripe.Charge | null;
    return ch && typeof ch === 'object' ? { id: ch.id, room: Math.max(0, ch.amount - (ch.amount_refunded || 0)) } : null;
  } catch { return null; }
}
/** A transfer tied to a charge can't be bigger than what the customer paid on it. A credit makes the owner's share bigger than the charge
 *  (rent $15, $5 credit: customer paid ~$10.89, owner gets $12.75) → the part the charge covers goes with source_transaction, the rest
 *  (the credit Lendo absorbs) from Lendo's own balance. Same keys on a retry = the same transfers, never a second payment. */
export async function transferFor(s: Stripe, o: { amount: number; destination: string; pi: string | null | undefined; group: string; metadata: Record<string, string>; key: string }) {
  const src = await chargeOf(s, o.pi);
  const tied = src ? Math.min(o.amount, src.room) : 0, rest = o.amount - tied;
  if (tied > 0) await s.transfers.create({ amount: tied, currency: 'usd', destination: o.destination, transfer_group: o.group, source_transaction: src!.id, metadata: o.metadata }, { idempotencyKey: o.key + '_src' });
  if (rest > 0) await s.transfers.create({ amount: rest, currency: 'usd', destination: o.destination, transfer_group: o.group, metadata: { ...o.metadata, part: 'lendo_balance' } }, { idempotencyKey: o.key + '_rest' });
}

// ---------- Owner balance + cash-out (Scott's 11/25 rule, built 12/1) ----------
// Rent is NOT sent at pickup any more: it sits in the owner's Lendo balance (rentals.paid_out = 0) until they cash out at /payout.
// 1 free cash-out per calendar quarter (ET), any cash-out of $200+ free, otherwise $2 (kept by Lendo: the transfers are $2 smaller).
// New owners (fraud review 11/30): until 3 rentals have come back, or for the first 30 days, a rental's rent is ready after RETURN, not pickup.
export const CASH_FREE_CENTS = 20000, CASH_FEE_CENTS = 200;
type Cashable = { kind: 'rental' | 'ext'; id: string; rental_id: string; pi: string | null; cents: number };

function quarterStart(): number {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric' }).formatToParts(new Date());
  const y = +p.find(x => x.type === 'year')!.value, m = +p.find(x => x.type === 'month')!.value;
  return Date.UTC(y, Math.floor((m - 1) / 3) * 3, 1, 5); /* midnight ET, give or take the DST hour */
}

export async function cashQuote(env: Env, owner: User): Promise<{ ready: number; later: number; fee: number; freeLeft: boolean; rows: Cashable[]; newOwner: boolean }> {
  const back = await env.DB.prepare(`SELECT COUNT(*) n FROM rentals WHERE owner_id = ? AND status IN ('returned','closed')`).bind(owner.id).first<{ n: number }>();
  const newOwner = (back?.n || 0) < 3 || Date.now() - owner.created_at < 30 * 86400000;
  const okStatus = newOwner ? `('returned','closed')` : `('picked_up','returned','closed')`;
  const rs = await env.DB.prepare(`SELECT * FROM rentals WHERE owner_id = ? AND paid_out = 0 AND rent_cents > 0 AND stripe_payment_intent IS NOT NULL AND (status IN ${okStatus} OR (status = 'canceled' AND late_cancel = 1))`).bind(owner.id).all<Rental>();
  const rows: Cashable[] = rs.results.filter(r => payoutOf(r) > 0).map(r => ({ kind: 'rental', id: r.id, rental_id: r.id, pi: r.combo_pi || r.stripe_payment_intent, cents: payoutOf(r) }));
  const xs = await env.DB.prepare(`SELECT x.id, x.rental_id, x.stripe_payment_intent pi, COALESCE(x.payout_cents, x.rent_cents) cents FROM rental_extensions x JOIN rentals r ON r.id = x.rental_id WHERE r.owner_id = ? AND r.status IN ${okStatus} AND x.status = 'confirmed' AND x.paid_out = 0 AND x.rent_cents > 0 AND x.total_cents >= 50 AND x.stripe_payment_intent IS NOT NULL`).bind(owner.id).all<{ id: string; rental_id: string; pi: string | null; cents: number }>().catch(() => ({ results: [] as { id: string; rental_id: string; pi: string | null; cents: number }[] }));
  for (const x of xs.results) if (x.cents > 0) rows.push({ kind: 'ext', ...x });
  const ready = rows.reduce((n, x) => n + x.cents, 0);
  const waiting = await payoutWaiting(env, owner.id);
  const used = await env.DB.prepare('SELECT COUNT(*) n FROM cashouts WHERE owner_id = ? AND created_at >= ?').bind(owner.id, quarterStart()).first<{ n: number }>().catch(() => null);
  const freeLeft = !(used?.n);
  return { ready, later: Math.max(0, waiting - ready), fee: ready >= CASH_FREE_CENTS || freeLeft ? 0 : CASH_FEE_CENTS, freeLeft, rows, newOwner };
}

/** send the owner's ready balance to their Stripe account (Stripe then pays their bank). Returns what was sent, or null when nothing could be */
export async function cashOut(env: Env, owner: User): Promise<{ sent: number; fee: number; items: number } | null> {
  const s = stripe(env);
  if (!s || !owner.stripe_account_id) return null;
  const q = await cashQuote(env, owner);
  if (q.ready <= q.fee) return null;
  let feeLeft = q.fee, sent = 0, items = 0, feeTaken = 0;
  for (const x of q.rows.sort((a, b) => b.cents - a.cents)) {
    const cut = Math.min(feeLeft, x.cents), amount = x.cents - cut;
    try {
      if (amount > 0) await transferFor(s, { amount, destination: owner.stripe_account_id, pi: x.pi, group: x.rental_id, metadata: { rental_id: x.rental_id, ...(x.kind === 'ext' ? { ext_id: x.id } : {}), ...(cut ? { cash_fee: String(cut) } : {}) }, key: `cash_${x.id}` });
      await env.DB.prepare(x.kind === 'ext' ? 'UPDATE rental_extensions SET paid_out = 1 WHERE id = ?' : 'UPDATE rentals SET paid_out = 1 WHERE id = ?').bind(x.id).run();
      await logEvent(env.DB, 'money.payout', { rental: x.rental_id, user: owner.id, cents: amount, data: { acct: owner.stripe_account_id, cashout: true, fee: cut || undefined, ext: x.kind === 'ext' ? x.id : undefined } });
      feeLeft -= cut; feeTaken += cut; sent += amount; items++;
    } catch (e) { await logErr(env.DB, 'cash out', e, { rental: x.rental_id, user: owner.id }); } /* one failed transfer never blocks the rest; it stays in the balance */
  }
  if (!items) return null;
  await env.DB.prepare('INSERT INTO cashouts (id, owner_id, cents, fee_cents, items, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind('co_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14), owner.id, sent, feeTaken, items, Date.now()).run().catch(e => logErr(env.DB, 'cashout row', e, { user: owner.id }));
  await logEvent(env.DB, 'money.cashout', { user: owner.id, cents: sent, data: { fee: feeTaken, items, free_quarter: q.freeLeft, acct: owner.stripe_account_id } });
  return { sent, fee: feeTaken, items };
}

// partial refund of a captured rental (late cancel)
export async function refundPart(env: Env, rental: Rental, amountCents: number): Promise<boolean> {
  const s = stripe(env);
  if (!s || !rental.stripe_payment_intent || amountCents <= 0) return false;
  await s.refunds.create({ payment_intent: rental.stripe_payment_intent, amount: amountCents, metadata: { rental_id: rental.id, reason: 'late_cancel' } }, { idempotencyKey: `latecancel_${rental.id}` });
  await logEvent(env.DB, 'money.refund', { rental: rental.id, cents: amountCents, data: { pi: rental.stripe_payment_intent, reason: 'late_cancel' } });
  return true;
}

export async function releaseHold(env: Env, rental: Rental): Promise<void> {
  const s = stripe(env);
  if (!s || !rental.stripe_payment_intent) return;
  if (rental.combo_pi && rental.combo_pi === rental.stripe_payment_intent) { /* paid inside a shared charge but never confirmed: give this item's part back */
    try { await s.refunds.create({ payment_intent: rental.combo_pi, amount: rental.total_cents, metadata: { rental_id: rental.id, reason: 'combo_release' } }, { idempotencyKey: `comborel_${rental.id}` }); await logEvent(env.DB, 'money.refund', { rental: rental.id, cents: rental.total_cents, data: { pi: rental.combo_pi, reason: 'combo_release' } }); } catch (e) { await logErr(env.DB, 'release shared charge', e, { rental: rental.id }); }
    return;
  }
  try { await s.paymentIntents.cancel(rental.stripe_payment_intent); await logEvent(env.DB, 'money.release', { rental: rental.id, data: { pi: rental.stripe_payment_intent } }); } catch (e) { await logErr(env.DB, 'release hold', e, { rental: rental.id }); }
}

/* Stripe Accounts v2 (11/30): Stripe refuses new Express accounts through Accounts v1 ("create connected accounts with POST /v2/core/accounts").
   Owners are recipients: they get transfers (rent − fee, claim payouts) and Stripe pays them out to their bank. Express dashboard → Stripe requires
   fees_collector + losses_collector = application. Transfers stay on /v1/transfers. */
const V2_VERSION = '2026-11-18.endive';
async function v2(env: Env, path: string, body?: unknown): Promise<any> {
  const r = await fetch('https://api.stripe.com/v2' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': V2_VERSION, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stripe v2 ${path} ${r.status}: ${j?.error?.code || ''} ${j?.error?.message || JSON.stringify(j).slice(0, 300)}`);
  return j;
}

export async function connectOnboardingUrl(env: Env, owner: User): Promise<{ url: string; accountId: string } | null> {
  if (!env.STRIPE_SECRET_KEY) return null;
  let acct = owner.stripe_account_id;
  /* Stripe asks every account for a website or product description; owners have none → fill it with their Lendo profile so they never see the question (Scott, 11/30) */
  const profile = { business_url: (owner as any).handle ? `${env.APP_URL}/${(owner as any).handle}` : env.APP_URL, product_description: 'Rents out their own personal items (tools, gear, household things) to neighbors through Lendo (lendo.co), a peer-to-peer rental marketplace. Paid by Lendo per rental.' };
  if (acct) { try { await v2(env, `/core/accounts/${acct}`, { defaults: { profile } }); } catch (e) { await logErr(env.DB, 'payout profile update', e, { user: owner.id }); } }
  const [first, ...rest] = (owner.name || '').trim().split(/\s+/); const last = rest.join(' ');
  if (!acct) {
    const a = await v2(env, '/core/accounts', {
      ...(owner.email ? { contact_email: owner.email } : {}),
      ...(owner.name ? { display_name: owner.name } : {}),
      dashboard: 'express',
      /* everything Lendo already knows goes in, so Stripe asks as little as possible (Scott, 11/30: owners aren't businesses) */
      identity: { country: 'us', entity_type: 'individual', individual: {
        ...(first ? { given_name: first } : {}), ...(last ? { surname: last } : {}),
        ...(owner.email ? { email: owner.email } : {}),
        ...(/^\+1\d{10}$/.test(owner.phone || '') ? { phone: owner.phone } : {}),
      } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' }, profile },
      metadata: { user_id: owner.id },
    });
    acct = a.id as string;
    await env.DB.prepare('UPDATE users SET stripe_account_id = ? WHERE id = ?').bind(acct, owner.id).run();
    await logEvent(env.DB, 'payout.account_created', { user: owner.id, data: { acct, v: 2 } });
  }
  const link = await v2(env, '/core/account_links', { account: acct, use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'currently_due', future_requirements: 'omit' }, refresh_url: `${env.APP_URL}/payout`, return_url: `${env.APP_URL}/payout?done=1` } } });
  return { url: link.url, accountId: acct! };
}

/** can this owner be paid? v2: the recipient's stripe_transfers feature is active; older v1 accounts: payouts_enabled */
export async function payoutsReady(env: Env, acct: string): Promise<boolean> {
  try {
    const a = await v2(env, `/core/accounts/${acct}?include=configuration.recipient`);
    return a?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === 'active';
  } catch {
    const s = stripe(env); if (!s) return false;
    return !!(await s.accounts.retrieve(acct)).payouts_enabled;
  }
}

// pay out captured-but-untransferred payouts (rent − Lendo fee; old rows: rent) once an owner connects
/** money waiting for this owner (rent not yet paid out + claim payouts owed). Payout setup is shown only when this is > 0 or the account exists (Scott, 11/30: only ask when money is waiting) */
export async function payoutWaiting(env: Env, ownerId: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(payout_cents, rent_cents)),0) s FROM rentals WHERE owner_id = ? AND status IN ('confirmed','picked_up','returned','closed') AND paid_out = 0 AND rent_cents > 0`).bind(ownerId).first<{ s: number }>().catch(() => null);
  const k = await env.DB.prepare(`SELECT COALESCE(SUM(c.owner_due_cents),0) s FROM claims c JOIN rentals r ON r.id = c.rental_id WHERE r.owner_id = ? AND c.owner_due_cents > 0 AND c.paid_out = 0`).bind(ownerId).first<{ s: number }>().catch(() => null);
  return (r?.s || 0) + (k?.s || 0);
}

/** claim payouts owed to an owner who wasn't connected when the claim settled (rent goes by cashOut, never here) */
export async function flushPendingPayouts(env: Env, owner: User): Promise<number> {
  const s = stripe(env);
  if (!s || !owner.stripe_account_id) return 0;
  let n = 0;
  const cs = await env.DB.prepare(`SELECT * FROM claims WHERE owner_id = ? AND settled_at IS NOT NULL AND owner_due_cents > 0 AND paid_out = 0 AND payout_ok = 1`).bind(owner.id).all<Claim>().catch(() => ({ results: [] as Claim[] }));
  for (const cl of cs.results) { try { if (await payClaim(env, cl, owner)) n++; } catch (e) { await logErr(env.DB, 'claim payout', e, { rental: cl.rental_id }); } }
  return n;
}

// ---------- Deposit hold: every rental, for the item's value (set by AI, src/lib/value.ts) ----------
// Placed on pickup day (rental page / cron / Handed over). Released when the owner says all good, 24h after return, or at cancel.
// Captured only by a final AI ruling on a claim (collectAward, src/lib/claims.ts). Card authorizations last ~7 days → renewed while
// the item is out or a claim is open.

// the rental's checkout saved the card: remember customer + card on the rental (webhook, after markHeld)
/** Several requests from one customer answered YES together (Scott, 11/25): ONE charge for the total on the card they saved, then each item's own hold is released.
 *  Everything else stays per item (rent, tax, fee, payout, deposit hold, refund: a part refund of the shared charge).
 *  true = every rental in `paid` now points at the shared, already-succeeded charge (accept() then finds it paid).
 *  false = nothing changed: the caller charges each item's hold the old way. A YES never fails because of this. */
export async function chargeTogether(env: Env, rs: Rental[], s: Stripe | null = stripe(env)): Promise<boolean> {
  const pay = rs.filter(r => r.status === 'held' && r.total_cents >= 50 && !!r.stripe_payment_intent && !r.combo_pi && !!r.stripe_customer && !!r.stripe_pm);
  if (!s || pay.length < 2 || pay.some(r => r.renter_id !== pay[0].renter_id || r.owner_id !== pay[0].owner_id)) return false;
  /* before any money moves: the columns this needs must exist (new deploy, migration not run yet) */
  try { await env.DB.prepare('SELECT combo_pi, hold_pi FROM rentals LIMIT 1').first(); }
  catch { try { await selfMigrate(env); await env.DB.prepare('SELECT combo_pi, hold_pi FROM rentals LIMIT 1').first(); } catch (e) { await logErr(env.DB, 'combined charge: no columns', e); return false; } }
  const ids = pay.map(r => r.id).sort(), total = pay.reduce((a, r) => a + r.total_cents, 0);
  const last = pay.reduce((a, r) => (r.created_at > a.created_at ? r : a), pay[0]); /* the card they used most recently */
  let pi: Stripe.PaymentIntent;
  try {
    /* same card on every item (each checkout saves its own copy): different cards → leave each charge on its own card */
    const fps = await Promise.all(pay.map(async r => (await s.paymentMethods.retrieve(r.stripe_pm!)).card?.fingerprint || r.stripe_pm!));
    if (new Set(fps).size !== 1) { await logEvent(env.DB, 'money.combo_skip', { rental: ids[0], data: { why: 'different cards', rentals: ids } }); return false; }
    pi = await s.paymentIntents.create({ amount: total, currency: 'usd', customer: last.stripe_customer!, payment_method: last.stripe_pm!, off_session: true, confirm: true,
      description: `Lendo · ${pay.length} items`, metadata: { rental_id: ids[0], rental_ids: ids.join(','), renter_id: pay[0].renter_id, kind: 'combined' } }, { idempotencyKey: `combo_${ids.join('_')}` });
  } catch (e) { await logErr(env.DB, 'combined charge', e, { rental: ids[0] }); await logEvent(env.DB, 'money.combo_skip', { rental: ids[0], data: { why: 'charge failed', rentals: ids } }); return false; }
  if (pi.status !== 'succeeded') {
    try { await s.paymentIntents.cancel(pi.id); } catch (e) { await logErr(env.DB, 'combined charge cancel', e, { rental: ids[0] }); }
    await logEvent(env.DB, 'money.combo_skip', { rental: ids[0], data: { why: 'charge ' + pi.status, pi: pi.id, rentals: ids } }); return false;
  }
  /* a retried attempt gets the same charge back from Stripe: never reuse one that was already refunded (undone below on an earlier try) */
  try { const ch = typeof pi.latest_charge === 'string' ? await s.charges.retrieve(pi.latest_charge) : pi.latest_charge; if (ch && (ch.refunded || ch.amount_refunded > 0)) { await logEvent(env.DB, 'money.combo_skip', { rental: ids[0], data: { why: 'earlier try was undone', pi: pi.id, rentals: ids } }); return false; } }
  catch (e) { await logErr(env.DB, 'combined charge check', e, { rental: ids[0] }); }
  try { /* all rows or none: a row left on its own hold would be charged twice */
    await env.DB.batch(pay.map(r => env.DB.prepare(`UPDATE rentals SET hold_pi = stripe_payment_intent, stripe_payment_intent = ?, combo_pi = ? WHERE id = ?`).bind(pi.id, pi.id, r.id)));
  } catch (e) {
    await logErr(env.DB, 'combined charge save', e, { rental: ids[0] });
    try { await s.refunds.create({ payment_intent: pi.id, metadata: { reason: 'combo_save_failed' } }, { idempotencyKey: `comboundo_${pi.id}` }); await logEvent(env.DB, 'money.refund', { rental: ids[0], cents: total, data: { pi: pi.id, reason: 'combo_save_failed' } }); } catch (e2) { await logErr(env.DB, 'combined charge undo', e2, { rental: ids[0] }); }
    return false;
  }
  await logEvent(env.DB, 'money.combo', { rental: ids[0], user: pay[0].renter_id, cents: total, data: { pi: pi.id, rentals: ids, each: pay.map(r => r.total_cents) } });
  for (const r of pay) { /* the per-item holds are no longer needed */
    try { await s.paymentIntents.cancel(r.stripe_payment_intent!); await logEvent(env.DB, 'money.release', { rental: r.id, data: { pi: r.stripe_payment_intent, why: 'combined', combo: pi.id } }); }
    catch (e) { await logErr(env.DB, 'release hold after combined charge', e, { rental: r.id }); } /* it expires by itself */
  }
  return true;
}

export async function rememberCard(env: Env, rentalId: string, piId: string | null): Promise<void> {
  const s = stripe(env); if (!s || !piId) return;
  try {
    const pi = await s.paymentIntents.retrieve(piId);
    const cust = typeof pi.customer === 'string' ? pi.customer : pi.customer?.id ?? null, pm = typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id ?? null;
    if (cust && pm) await env.DB.prepare('UPDATE rentals SET stripe_customer = ?, stripe_pm = ? WHERE id = ?').bind(cust, pm, rentalId).run();
    /* the card's fingerprint: one promo credit per card (credit.ts cardReused). Separate write: before the migration runs it just fails quietly */
    const fp = pm ? (typeof pi.payment_method === 'object' && pi.payment_method?.card?.fingerprint) || (await s.paymentMethods.retrieve(pm)).card?.fingerprint || null : null;
    if (fp) await env.DB.prepare('UPDATE rentals SET card_fp = ? WHERE id = ?').bind(fp, rentalId).run().catch(() => 0);
  } catch (e) { await logErr(env.DB, 'remember card', e, { rental: rentalId }); }
}

// 'held' | 'failed' | 'skip' (no hold on this rental, or already held/released)
export async function placeDeposit(env: Env, r: Rental, renew = false): Promise<'held' | 'failed' | 'skip'> {
  if (!(r.deposit_cents! > 0)) return 'skip';
  if (!renew && (r.deposit_status === 'held' || r.deposit_status === 'released')) return 'skip';
  const s = stripe(env);
  if (!s) { /* dev: pretend */ await env.DB.prepare(`UPDATE rentals SET deposit_status = 'held', deposit_at = ? WHERE id = ?`).bind(Date.now(), r.id).run(); return 'held'; }
  if (!r.stripe_customer || !r.stripe_pm) { await env.DB.prepare(`UPDATE rentals SET deposit_status = 'failed' WHERE id = ?`).bind(r.id).run(); await logEvent(env.DB, 'money.deposit_failed', { rental: r.id, user: r.renter_id, cents: r.deposit_cents, data: { why: 'no saved card' } }); return 'failed'; }
  try {
    const pi = await s.paymentIntents.create({ amount: r.deposit_cents!, currency: 'usd', customer: r.stripe_customer, payment_method: r.stripe_pm, off_session: true, confirm: true, capture_method: 'manual',
      description: `Lendo deposit hold · rental ${r.id}`, metadata: { rental_id: r.id, kind: 'deposit' } },
      { idempotencyKey: `dep_${r.id}_${r.stripe_pm}_${renew ? 'r' + Math.floor(Date.now() / 86400000) : Math.floor(Date.now() / 60000)}` }); /* per minute: a retry after a decline isn't replayed; cron + page in the same minute share one hold */
    if (pi.status !== 'requires_capture') throw new Error(`deposit ${pi.id} is ${pi.status}`);
    if (renew && r.deposit_pi && r.deposit_pi !== pi.id) { try { await s.paymentIntents.cancel(r.deposit_pi); } catch { /* old one may have lapsed */ } }
    await env.DB.prepare(`UPDATE rentals SET deposit_pi = ?, deposit_status = 'held', deposit_at = ? WHERE id = ?`).bind(pi.id, Date.now(), r.id).run();
    await logEvent(env.DB, renew ? 'money.deposit_renewed' : 'money.deposit_held', { rental: r.id, user: r.renter_id, cents: r.deposit_cents, data: { pi: pi.id } });
    return 'held';
  } catch (e) {
    if (renew) { await logErr(env.DB, 'deposit renew failed', e, { rental: r.id }); return 'failed'; } /* keep the old hold while it lasts */
    await env.DB.prepare(`UPDATE rentals SET deposit_status = 'failed' WHERE id = ?`).bind(r.id).run();
    await logEvent(env.DB, 'money.deposit_failed', { rental: r.id, user: r.renter_id, cents: r.deposit_cents, data: { err: String((e as Error)?.message || e).slice(0, 300) } });
    return 'failed';
  }
}

export async function releaseDeposit(env: Env, r: Rental): Promise<void> {
  if (r.deposit_status !== 'held') return;
  const s = stripe(env);
  if (s && r.deposit_pi) { try { await s.paymentIntents.cancel(r.deposit_pi); } catch (e) { await logErr(env.DB, 'release deposit', e, { rental: r.id }); } }
  await env.DB.prepare(`UPDATE rentals SET deposit_status = 'released' WHERE id = ?`).bind(r.id).run();
  await logEvent(env.DB, 'money.deposit_released', { rental: r.id, user: r.renter_id, cents: r.deposit_cents, data: { pi: r.deposit_pi } });
}

// card didn't take the hold → customer adds a card (Checkout, setup mode); webhook saves it and retries
export async function cardSetupUrl(env: Env, r: Rental): Promise<string | null> {
  const s = stripe(env); if (!s) return null;
  const session = await s.checkout.sessions.create({ mode: 'setup', currency: 'usd', ...(r.stripe_customer ? { customer: r.stripe_customer } : { customer_creation: 'always' as const }),
    metadata: { deposit_for: r.id }, success_url: `${env.APP_URL}/r/${r.id}?card=1`, cancel_url: `${env.APP_URL}/r/${r.id}` });
  return session.url;
}
export async function cardFromSetup(env: Env, cs: Stripe.Checkout.Session): Promise<string | null> {
  const s = stripe(env); const rid = cs.metadata?.deposit_for; if (!s || !rid || !cs.setup_intent) return null;
  const si = await s.setupIntents.retrieve(typeof cs.setup_intent === 'string' ? cs.setup_intent : cs.setup_intent.id);
  const pm = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id ?? null, cust = typeof si.customer === 'string' ? si.customer : si.customer?.id ?? (typeof cs.customer === 'string' ? cs.customer : null);
  if (pm && cust) await env.DB.prepare(`UPDATE rentals SET stripe_customer = ?, stripe_pm = ?, deposit_status = CASE WHEN deposit_status = 'failed' THEN 'due' ELSE deposit_status END WHERE id = ?`).bind(cust, pm, rid).run();
  return rid;
}

// ---------- Claims: a final AI ruling says the customer owes `cents` (≤ the deposit) ----------
// Capture it from the hold (the rest of the hold is released by Stripe); if the hold lapsed, charge the saved card.
// Safe to run again for the same claim (settle retries a few times before Lendo covers it): a capture or charge that already
// went through is found and counted, never taken twice. Returns what was actually collected.
export async function collectAward(env: Env, r: Rental, cents: number, claimId: string, attempt = 0): Promise<{ cents: number; how: 'hold' | 'card' | 'none'; pi: string | null }> {
  const s = stripe(env);
  const mark = () => env.DB.prepare(`UPDATE rentals SET deposit_status = 'captured' WHERE id = ?`).bind(r.id).run();
  if (cents < 50) return { cents: 0, how: 'none', pi: null };
  if (!s) { await mark(); await logEvent(env.DB, 'money.claim_collected', { rental: r.id, user: r.renter_id, cents, data: { dev: true, claim: claimId } }); return { cents, how: 'hold', pi: null }; }
  if (r.deposit_pi && (r.deposit_status === 'held' || r.deposit_status === 'captured')) {
    try {
      const pi = await s.paymentIntents.retrieve(r.deposit_pi);
      if (pi.status === 'succeeded') { await mark(); return { cents: pi.amount_received, how: 'hold', pi: pi.id }; } /* a retry after the capture went through */
      if (pi.status === 'requires_capture') {
        const amt = Math.min(cents, pi.amount_capturable);
        await s.paymentIntents.capture(pi.id, { amount_to_capture: amt }); /* a PaymentIntent can only be captured once; the status check above covers a repeat */
        await mark();
        await logEvent(env.DB, 'money.claim_collected', { rental: r.id, user: r.renter_id, cents: amt, data: { pi: pi.id, how: 'hold', hold: pi.amount_capturable, claim: claimId } });
        return { cents: amt, how: 'hold', pi: pi.id };
      }
    } catch (e) {
      await logErr(env.DB, 'claim capture', e, { rental: r.id });
      /* second review (11/24): a capture can go through even when its answer errors. Look again before charging the card,
         and while the hold is still capturable leave it for the next try instead of charging the card on top of it */
      try {
        const again = await s.paymentIntents.retrieve(r.deposit_pi);
        if (again.status === 'succeeded') { await mark(); await logEvent(env.DB, 'money.claim_collected', { rental: r.id, user: r.renter_id, cents: again.amount_received, data: { pi: again.id, how: 'hold', claim: claimId, late: true } }); return { cents: again.amount_received, how: 'hold', pi: again.id }; }
        if (again.status === 'requires_capture') return { cents: 0, how: 'none', pi: null };
      } catch { return { cents: 0, how: 'none', pi: null }; }
    }
  }
  if (r.stripe_customer && r.stripe_pm) {
    try {
      /* an earlier attempt may have charged the card even though its answer never arrived: look before charging again */
      const prior = (await s.paymentIntents.list({ customer: r.stripe_customer, limit: 30 })).data.find(x => x.metadata?.claim_id === claimId && x.status === 'succeeded');
      if (prior) { await mark(); return { cents: prior.amount_received, how: 'card', pi: prior.id }; }
      const pi = await s.paymentIntents.create({ amount: cents, currency: 'usd', customer: r.stripe_customer, payment_method: r.stripe_pm, off_session: true, confirm: true,
        description: `Lendo claim · rental ${r.id}`, metadata: { rental_id: r.id, kind: 'claim', claim_id: claimId } }, { idempotencyKey: `claimchg_${claimId}_${attempt}` });
      if (pi.status === 'succeeded') {
        await mark();
        await logEvent(env.DB, 'money.claim_collected', { rental: r.id, user: r.renter_id, cents, data: { pi: pi.id, how: 'card', claim: claimId } });
        return { cents, how: 'card', pi: pi.id };
      }
    } catch (e) { await logErr(env.DB, 'claim charge', e, { rental: r.id }); }
  }
  await logEvent(env.DB, 'money.claim_uncollected', { rental: r.id, user: r.renter_id, cents, data: { claim: claimId } });
  return { cents: 0, how: 'none', pi: null };
}

// Pay the owner what a settled claim owes them (claims.owner_due_cents; no Lendo fee on it). For now every claim payout is
// released by a person after a FaceTime call with the owner (claims.payout_ok, /admin/claims; Scott, 11/24). No connected
// account yet → paid when they connect (flushPendingPayouts).
export async function payClaim(env: Env, cl: Claim, owner: User): Promise<boolean> {
  const s = stripe(env);
  if (cl.paid_out || cl.owner_due_cents <= 0 || !cl.payout_ok) return false;
  if (!s) { await env.DB.prepare('UPDATE claims SET paid_out = 1 WHERE id = ?').bind(cl.id).run(); await logEvent(env.DB, 'money.claim_payout', { rental: cl.rental_id, user: owner.id, cents: cl.owner_due_cents, data: { dev: true, claim: cl.id } }); return true; }
  if (!owner.stripe_account_id) return false;
  /* pay out of the collected charge itself when it covers it (no wait for the balance to clear) */
  let src: string | undefined;
  if (cl.collect_pi && cl.collected_cents >= cl.owner_due_cents) { try { const pi = await s.paymentIntents.retrieve(cl.collect_pi); src = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id; } catch { /* falls back to the balance */ } }
  await s.transfers.create({ amount: cl.owner_due_cents, currency: 'usd', destination: owner.stripe_account_id, transfer_group: cl.rental_id, ...(src ? { source_transaction: src } : {}), metadata: { rental_id: cl.rental_id, claim_id: cl.id } }, { idempotencyKey: `claimpay_${cl.id}` });
  await env.DB.prepare('UPDATE claims SET paid_out = 1 WHERE id = ?').bind(cl.id).run();
  await logEvent(env.DB, 'money.claim_payout', { rental: cl.rental_id, user: owner.id, cents: cl.owner_due_cents, data: { acct: owner.stripe_account_id, claim: cl.id, from_charge: !!src } });
  return true;
}

// Bank dispute (chargeback) on a Lendo charge: put the evidence file on it. submit=false leaves it as a draft in the
// Stripe dashboard for a person to send; submit=true sends it (final, can't be changed after).
export async function disputeEvidence(env: Env, disputeId: string, ev: { text: string; product: string; name?: string | null; email?: string | null; serviceDate?: string | null; disclosure: string; files: { key: string; as: 'customer_signature' | 'service_documentation' | 'uncategorized_file' }[] }, submit: boolean): Promise<boolean> {
  const s = stripe(env); if (!s) return false;
  const evidence: Stripe.DisputeUpdateParams.Evidence = { product_description: ev.product.slice(0, 1000), uncategorized_text: ev.text.slice(0, 19000), cancellation_policy_disclosure: ev.disclosure.slice(0, 1000),
    ...(ev.name ? { customer_name: ev.name } : {}), ...(ev.email ? { customer_email_address: ev.email } : {}), ...(ev.serviceDate ? { service_date: ev.serviceDate } : {}) };
  for (const f of ev.files) {
    try {
      const o = await env.PHOTOS.get(f.key); if (!o || o.size > 4_000_000) continue;
      const up = await s.files.create({ purpose: 'dispute_evidence', file: { data: new Uint8Array(await o.arrayBuffer()), name: f.key.split('/').pop() || 'photo.jpg', type: 'application/octet-stream' } as any });
      (evidence as any)[f.as] = up.id;
    } catch (e) { await logErr(env.DB, `dispute file ${disputeId} ${f.key}`, e); }
  }
  await s.disputes.update(disputeId, { evidence, submit });
  return true;
}
