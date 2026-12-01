// Promo credit guards (fraud review 11/30, claude/lendo-fraud-review.md in the Lendo project):
// 1. a credit is used once a rental with it was held or went ahead, or was canceled after the owner's YES (late cancel).
//    Declined / expired / canceled before YES gives it back.
// 2. one credit per card: a card that already got a credit on another account doesn't get a second one.
// 3. no credit for non-fixed VoIP numbers (TextNow, Google Voice…): Twilio Lookup, once per person, only when a credit is about to be used.
import type { Env, Rental, User } from './env';
import { twilioBasic } from './auth';
import { logErr, logEvent } from './log';
import { releaseHold } from './stripe';
import { setRentalStatus, userById } from './db';
import { textUser } from './blooio';
import { money } from './util';

export const CREDIT_USED = `(status IN ('held','confirmed','picked_up','returned','closed') OR (status = 'canceled' AND late_cancel = 1))`;

/** the credit this person still has (0 when used or on a VoIP number) */
export async function creditLeft(env: Env, u: User | null | undefined): Promise<number> {
  if (!u || !((u.promo_cents || 0) > 0) || u.line_type === 'nonFixedVoip') return 0;
  const n = await env.DB.prepare(`SELECT COUNT(*) n FROM rentals WHERE renter_id = ? AND credit_cents > 0 AND ${CREDIT_USED}`).bind(u.id).first<{ n: number }>();
  return n?.n ? 0 : u.promo_cents;
}

/** true = no credit for this number. Lookup down or not set up → allowed (never blocks an honest person on our error) */
export async function voipBlocked(env: Env, u: User): Promise<boolean> {
  if (u.line_type) return u.line_type === 'nonFixedVoip';
  const auth = twilioBasic(env);
  if (!auth || !/^\+1\d{10}$/.test(u.phone)) return false;
  try {
    const res = await fetch(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(u.phone)}?Fields=line_type_intelligence`, { headers: { authorization: auth } });
    if (!res.ok) { await logErr(env.DB, 'line type lookup', new Error(`HTTP ${res.status}`), { user: u.id }); return false; }
    const type = ((await res.json()) as any)?.line_type_intelligence?.type as string | undefined;
    if (!type) return false;
    await env.DB.prepare('UPDATE users SET line_type = ? WHERE id = ?').bind(type, u.id).run().catch(() => 0);
    await logEvent(env.DB, 'credit.line_type', { user: u.id, data: { type } });
    u.line_type = type;
    return type === 'nonFixedVoip';
  } catch (e) { await logErr(env.DB, 'line type lookup', e, { user: u.id }); return false; }
}

/** this rental's card already got a credit on another account */
export async function cardReused(env: Env, r: Rental): Promise<boolean> {
  if (!(r.credit_cents > 0) || !r.card_fp) return false;
  const n = await env.DB.prepare(`SELECT COUNT(*) n FROM rentals WHERE card_fp = ? AND renter_id != ? AND credit_cents > 0 AND ${CREDIT_USED}`).bind(r.card_fp, r.renter_id).first<{ n: number }>().catch(() => null);
  return !!n?.n;
}

/** checkout came back on a card that already got a credit on another account: release the hold, cancel before the owner hears of it,
 *  take the credit off this account, and tell the customer they can rent it again without it */
export async function creditCardReused(env: Env, r: Rental, pi: string | null): Promise<void> {
  await releaseHold(env, { ...r, stripe_payment_intent: pi });
  await setRentalStatus(env.DB, r.id, 'canceled', { expires_at: null });
  await env.DB.prepare('UPDATE users SET promo_cents = 0 WHERE id = ?').bind(r.renter_id).run();
  await logEvent(env.DB, 'credit.card_reused', { user: r.renter_id, rental: r.id, cents: r.credit_cents, data: { fp: r.card_fp } });
  const renter = await userById(env.DB, r.renter_id);
  if (renter) await textUser(env, renter, `The ${money(r.credit_cents)} credit is one per card, and this card already used it, so that request was canceled before it went out · nothing was charged · rent it again without the credit: ${env.APP_URL}/i/${r.listing_id}`, 'rental', r.id);
}

/** Fraud review 11/30 #6: the card on this rental is one the item's OWNER has paid with on Lendo (owner and customer share a card →
 *  likely the same person or a friend farming credits / cashing out a card). The rental goes ahead; it lands in /admin/flags for a look. */
export async function sameCardFlag(env: Env, r: Rental): Promise<void> {
  if (!r.card_fp) return;
  const hit = await env.DB.prepare('SELECT id FROM rentals WHERE renter_id = ? AND card_fp = ? LIMIT 1').bind(r.owner_id, r.card_fp).first<{ id: string }>().catch(() => null);
  if (!hit) return;
  const dup = await env.DB.prepare(`SELECT id FROM flags WHERE rental_id = ? AND reason = 'same_card' LIMIT 1`).bind(r.id).first().catch(() => null);
  if (dup) return;
  const t = Date.now();
  await env.DB.prepare(`INSERT INTO flags (id, kind, target_id, rental_id, reason, category, note, reporter_id, status, assignee, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'new',?,?,?)`)
    .bind('f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), 'rental', r.id, r.id, 'same_card', 'scam', `Lendo check: the customer's card is one the owner has also paid with (rental ${hit.id})`, 'lendo', 'owner', t, t).run();
  await logEvent(env.DB, 'fraud.same_card', { user: r.renter_id, rental: r.id, data: { owner: r.owner_id, other: hit.id } });
}
