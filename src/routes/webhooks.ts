import { twilioSigOk } from '../lib/twiliosms';
import { answerPending, actOn, intentContext, parseIntent, statusBackstop } from '../lib/intent';
import { logErr, logEvent } from '../lib/log';
import { CONFIRM_ASK, KEEP_ASK, recordTap, TAP_RE } from '../lib/blooio';
import { acceptExt, declineExt, extById, extFromSession, heldExtForOwner, markExtHeld } from '../lib/extend';
import { turnOff } from '../lib/alerts';
import { Hono, type Context } from 'hono';
import type Stripe from 'stripe';
import type { Env, Rental, User, Vars } from '../lib/env';
import { cardFromSetup, rememberCard, stripe, chargeTogether } from '../lib/stripe';
import { cardReused, creditCardReused, sameCardFlag } from '../lib/credit';
import { parseInbound, textUser } from '../lib/blooio';
import { linqOn, linqParse, linqShareCard, linqVerify } from '../lib/linq';
import { ensureUser, rentalById, unpauseTexted, userByPhone, userById } from '../lib/db';
import { loginLink, approvePair, pairNext } from '../lib/auth';
import { parseHM, hm12, accept, activeRentalFor, decline, holdDeposit, markHeld, relay, heldTogether, payoutAsk } from '../lib/rentals';
import { onDispute } from '../lib/claims';
import { handoffText, timeChase } from '../lib/handoff';
import { hmacHex, normPhone, timingSafeEq, firstName, money, fmtDay } from '../lib/util';

export const webhooks = new Hono<{ Bindings: Env; Variables: Vars }>();

// ---------- Stripe ----------
webhooks.post('/webhooks/stripe', async (c) => {
  const s = stripe(c.env);
  if (!s || !c.env.STRIPE_WEBHOOK_SECRET) return c.text('stripe not configured', 501);
  const sig = c.req.header('stripe-signature') || '';
  const raw = await c.req.text();
  let ev: Stripe.Event;
  try { ev = await s.webhooks.constructEventAsync(raw, sig, c.env.STRIPE_WEBHOOK_SECRET); } catch (e) { await logEvent(c.env.DB, 'stripe.bad_signature', {}); return c.text('bad signature', 400); }
  /* Stripe sends an event again when it isn't sure we got it: one that finished here is never run twice (marked at the end, so a run that failed halfway is retried) */
  if (await c.env.DB.prepare('SELECT 1 FROM events WHERE kind = ? AND data = ? LIMIT 1').bind('stripe.done', ev.id).first().catch(() => null)) return c.json({ received: true, dup: true });
  { const o: any = ev.data.object; await logEvent(c.env.DB, 'stripe.' + ev.type, { rental: o?.metadata?.rental_id || o?.client_reference_id || null, cents: o?.amount_total ?? o?.amount ?? null, data: { id: ev.id, obj: o?.id, ext: o?.metadata?.ext_id ?? null } }); }
  if (ev.type === 'checkout.session.completed') {
    const cs = ev.data.object as Stripe.Checkout.Session;
    const xid = extFromSession(cs);
    const rid = xid ? null : cs.metadata?.rental_id || cs.client_reference_id;
    if (xid) await markExtHeld(c.env, xid, typeof cs.payment_intent === 'string' ? cs.payment_intent : cs.payment_intent?.id ?? null, cs.id);
    if (cs.mode === 'setup') { /* new card for a deposit hold that didn't take → save it, try again */
      const did = await cardFromSetup(c.env, cs); const r = did ? await rentalById(c.env.DB, did) : null;
      if (r && (r.status === 'confirmed' || r.status === 'picked_up') && r.deposit_status === 'due') await holdDeposit(c.env, r);
    } else if (rid) {
      const r = await rentalById(c.env.DB, rid);
      const pi = typeof cs.payment_intent === 'string' ? cs.payment_intent : cs.payment_intent?.id ?? null;
      if (r) await rememberCard(c.env, r.id, pi); /* every rental: the deposit hold at pickup (and any claim) uses this card */
      const r2 = r ? await rentalById(c.env.DB, r.id) : null;
      if (r2 && r2.status === 'requested' && await cardReused(c.env, r2)) await creditCardReused(c.env, r2, pi); /* one credit per card: the request never reaches the owner */
      else if (r) { await markHeld(c.env, r, pi, cs.id); if (r2) await sameCardFlag(c.env, r2).catch(() => 0); }
    }
  } else if (ev.type === 'checkout.session.expired') {
    const cs = ev.data.object as Stripe.Checkout.Session;
    const rid = cs.metadata?.rental_id;
    const xid = extFromSession(cs);
    if (xid) { const x = await extById(c.env, xid); if (x && x.status === 'requested') await declineExt(c.env, x, 'canceled'); }
    if (rid) { const r = await rentalById(c.env.DB, rid); if (r && r.status === 'requested') await decline(c.env, r, 'canceled'); }
  } else if (ev.type === 'payment_intent.canceled') {
    const pi = ev.data.object as Stripe.PaymentIntent;
    const r = await c.env.DB.prepare('SELECT * FROM rentals WHERE stripe_payment_intent = ?').bind(pi.id).first<Rental>();
    // a free / sub-50¢ rental is released on purpose at accept — not an expiry
    if (r && r.status === 'held' && r.total_cents >= 50) await decline(c.env, r, 'expired');
  } else if (ev.type === 'charge.dispute.created' || ev.type === 'charge.dispute.closed' || ev.type === 'charge.dispute.updated') {
    /* bank dispute (chargeback): evidence file onto it, admin told, guarantee cap applied when it closes (claims.ts) */
    try { await onDispute(c.env, ev.data.object as Stripe.Dispute, ev.type); } catch (e) { await logErr(c.env.DB, 'dispute webhook', e); }
  }
  await logEvent(c.env.DB, 'stripe.done', { data: ev.id });
  return c.json({ received: true });
});

// ---------- Blooio inbound texts ----------
// Keywords: YES / NO (owner answers a held request), HERE, STOP, STOP NUDGES, START, LIST, HELP.
// Anything else relays to the other party of the sender's most recent active rental.
webhooks.post('/webhooks/blooio', async (c) => {
  try { return await blooioInbound(c); }
  catch (e: any) { await logErr(c.env.DB, 'blooio inbound', e); await c.env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('last_inbound_err', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(`${Date.now()} ${e?.stack || e}`.slice(0, 1500)).run(); return c.json({ ok: false }, 500); }
});
async function blooioInbound(c: Context<{ Bindings: Env; Variables: Vars }>) {
  const raw = await c.req.text();
  /* Blooio retired (Scott, 11/27): with no signing secret, only local dev may post here — never accept unsigned texts in production */
  if (!c.env.BLOOIO_WEBHOOK_SECRET && !/^(localhost|127\.0\.0\.1)$/.test(new URL(c.req.url).hostname)) return c.json({ ok: false }, 404);
  if (c.env.BLOOIO_WEBHOOK_SECRET) {
    // v4: X-Blooio-Signature: t=<unix>,v1=<hex hmac-sha256 of "<t>.<raw body>">; also accept a bare hex (older docs)
    const hdr = c.req.header('x-blooio-signature') || '';
    const parts = Object.fromEntries(hdr.split(',').map(kv => kv.split('=').map(s => s.trim())).filter(a => a.length === 2));
    let ok = false;
    if (parts.t && parts.v1) {
      const want = await hmacHex(c.env.BLOOIO_WEBHOOK_SECRET, `${parts.t}.${raw}`);
      ok = timingSafeEq(parts.v1, want) && Math.abs(Date.now() / 1000 - parseInt(parts.t, 10) / (parts.t.length > 10 ? 1000 : 1)) < 600;
    } else if (hdr) {
      ok = timingSafeEq(hdr.replace(/^sha256=/, ''), await hmacHex(c.env.BLOOIO_WEBHOOK_SECRET, raw));
    }
    if (!ok) return c.text('bad signature', 401);
  }
  let j: any; try { j = JSON.parse(raw); } catch { return c.text('bad json', 400); }
  const ev = (c.req.header('x-blooio-event') || j.event || j.type || '').toString();
  if (ev && ev !== 'message.received') {
    if (/reaction|tapback/i.test(ev)) { const d = j.data || j; const ph = normPhone(String(d.sender || d.external_id || d.from || d.handle || '')); const tu = ph ? await userByPhone(c.env.DB, ph) : null; if (tu && d.direction !== 'outbound' && !d.is_from_me) { await recordTap(c.env, tu.id, 'tapback ' + (d.reaction || d.type || '')); await logEvent(c.env.DB, 'text.tap', { user: tu.id }); } return c.json({ ok: true, tap: !!tu }); }
    /* delivery receipts (message.sent / delivered / failed / read …) → events 'text.status', matched to outbound_texts.provider_id in /admin/texts */
    if (ev.startsWith('message.')) { const d = j.data || j; await logEvent(c.env.DB, 'text.status', { data: { status: ev.slice(8), id: d.message_id || d.id || j.message_id || null, to: String(d.external_id || d.recipient || d.to || d.chat_id || '').slice(-4), err: d.error || d.error_message || d.reason || null, via: d.protocol || d.service || null } }); }
    return c.json({ ok: true, logged: ev });
  }
  const m = parseInbound(j);
  // debug breadcrumb: last inbound seen (event + sender suffix + time); no message text stored
  c.executionCtx.waitUntil(c.env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('last_inbound', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ t: Date.now(), ev, from: m ? String(m.from).slice(-4) : null })).run().then(() => {}));
  if (!m) return c.json({ ok: true, ignored: 'no sender' });
  return inboundText(c, normPhone(m.from) || m.from, m.text, false);
}
/* Linq: iMessage/RCS/SMS in one; same handling as Blooio. Subscribe message.received (+ delivery events) to https://lendo.co/webhooks/linq */
webhooks.post('/webhooks/linq', async (c) => {
  try {
    const raw = await c.req.text();
    /* no secret = refuse (12/2): never take unsigned texts in production; only local dev may post unsigned */
    if (!c.env.LINQ_WEBHOOK_SECRET && !/^(localhost|127\.0\.0\.1)$/.test(new URL(c.req.url).hostname)) { await logEvent(c.env.DB, 'linq.no_secret', {}); return c.text('not configured', 501); }
    if (c.env.LINQ_WEBHOOK_SECRET && !(await linqVerify(c.env.LINQ_WEBHOOK_SECRET, k => c.req.header(k), raw))) return c.text('bad signature', 401);
    let j: any; try { j = JSON.parse(raw); } catch { return c.text('bad json', 400); }
    const m = linqParse(j);
    if (!m) return c.json({ ok: true });
    /* at-least-once delivery: drop repeats by event id */
    const eid = String(j.event_id || ''); if (eid) { const seen = await c.env.DB.prepare('SELECT 1 FROM events WHERE kind = ? AND data = ? LIMIT 1').bind('linq.event', eid).first().catch(() => null); if (seen) return c.json({ ok: true, dup: true }); await logEvent(c.env.DB, 'linq.event', { data: eid }); }
    if (m.event === 'phone_number.status_updated') { /* line health (Healthy / Watch / Needs Attention / Delivery Limited); Delivery Limited → textUser sends by SMS + email */
      const d = j.data || {}; const st = String(d.new_state || d.state || d.reputation?.state || d.new_reputation || d.status || '');
      await c.env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('linq_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ state: st, prev: d.previous_state || null, t: Date.now() })).run();
      await logEvent(c.env.DB, 'linq.line', { data: { state: st, prev: d.previous_state || null, number: d.phone_number || d.number || null } });
      return c.json({ ok: true, line: st });
    }
    if (m.event !== 'message.received') {
      if (m.event === 'reaction.added') { const d = j.data || {}; const ph = normPhone(String(d.from || d.from_handle?.handle || '')); const tu = ph && !d.is_from_me ? await userByPhone(c.env.DB, ph) : null; if (tu) { await recordTap(c.env, tu.id, 'tapback ' + (d.reaction_type || '')); await logEvent(c.env.DB, 'text.tap', { user: tu.id });
          /* a 👍 on a confirm ask = the confirmation; only when the liked text can be found and it asked to confirm */
          const mid = String(d.message_id || d.message?.id || d.target_message_id || ''); const liked = mid ? await c.env.DB.prepare('SELECT body, rental_id FROM outbound_texts WHERE provider_id = ? AND user_id = ?').bind(mid, tu.id).first<{ body: string; rental_id: string | null }>().catch(() => null) : null;
          if (liked && /to confirm/i.test(liked.body) && !/dislike|question|thumbs_?down/i.test(String(d.reaction_type || ''))) await handoffText(c.env, tu, '👍', '', liked).catch(() => false); } return c.json({ ok: true, tap: !!tu }); }
      if (m.event.startsWith('message.')) { const d = j.data || {}; await logEvent(c.env.DB, 'text.status', { data: { status: m.event.slice(8), id: d.id || d.message_id || d.message?.id || null, err: d.error || d.error_message || d.reason || null, via: d.service || null } }); }
      return c.json({ ok: true, logged: m.event });
    }
    c.executionCtx.waitUntil(c.env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('last_inbound', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ t: Date.now(), ev: 'linq ' + m.event, from: String(m.from).slice(-4), via: m.service || null })).run().then(() => {}));
    if (m.mine || !m.from || !m.text) return c.json({ ok: true, ignored: true });
    return inboundText(c, normPhone(m.from) || m.from, m.text, /sms|rcs/i.test(m.service || ''));
  } catch (e: any) { await logErr(c.env.DB, 'linq inbound', e); return c.json({ ok: false }, 500); }
});
/* Android: texts to the Twilio SMS number (form-encoded), same handling as Blooio; replies go back by Twilio */
webhooks.post('/webhooks/twilio', async (c) => {
  const f = Object.fromEntries(Object.entries(await c.req.parseBody()).map(([k, v]) => [k, String(v)]));
  const url = c.env.APP_URL.replace(/\/$/, '') + '/webhooks/twilio';
  if (!(await twilioSigOk(c.env, url, f, c.req.header('x-twilio-signature') || ''))) return c.text('bad signature', 401);
  try { await inboundText(c, normPhone(f.From || '') || f.From || '', String(f.Body || ''), true); }
  catch (e: any) { await logErr(c.env.DB, 'twilio inbound', e); }
  return c.body('<Response></Response>', 200, { 'content-type': 'text/xml' });
});
/* "Rent Ladder 11/28-11/30 · ref DmiAdDFHvG0D" (the item page's Rent button for someone not logged in) → where the login link should land */
async function rentAsk(env: Env, text: string): Promise<{ id: string; name: string; next: string } | null> {
  const m = /^\s*rent\b[\s\S]*?(\d{1,2})\/(\d{1,2})\s*[-–]\s*(\d{1,2})\/(\d{1,2})[\s\S]*?\bref\s+([A-Za-z0-9_-]{6,24})/i.exec(text); if (!m) return null;
  const it = await env.DB.prepare(`SELECT id, name FROM listings WHERE id = ? AND status = 'live'`).bind('l_' + m[5]).first<{ id: string; name: string }>().catch(() => null); if (!it) return null;
  const now = new Date(), y = now.getUTCFullYear(), day = (mo: number, d: number, from: string) => { let s = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; if (s < from) s = `${y + 1}${s.slice(4)}`; return s; };
  const today = new Date(now.getTime() - 36 * 3600e3).toISOString().slice(0, 10), start = day(+m[1], +m[2], today), end = day(+m[3], +m[4], start);
  return { id: it.id, name: it.name, next: `/i/${it.id}?start=${start}&end=${end}` };
}
/* toll-free senders and texts carrying opt-out boilerplate are marketing, not people */
export const isSpam = (phone: string, text: string) => /^\+18(00|33|44|55|66|77|88)\d{7}$/.test(phone) || /\b(reply|text|txt)\s+stop\b|\bstop\s+to\s+(end|stop|opt|quit|unsub|cancel)|\bmsg\s*&\s*data\s+rates\b/i.test(text);
async function inboundText(c: Context<{ Bindings: Env; Variables: Vars }>, phone: string, body: string, sms: boolean) {
  if (sms) { const u0 = await userByPhone(c.env.DB, phone); if (u0) await c.env.DB.prepare('UPDATE users SET android = 1 WHERE id = ?').bind(u0.id).run(); }
  const m = { text: body };
  const user = await userByPhone(c.env.DB, phone);
  const text = m.text.trim();
  if (user && TAP_RE.test(text)) { await recordTap(c.env, user.id, text); await logEvent(c.env.DB, 'text.tap', { user: user.id });
    if (/^(Liked|Loved|Emphasized)\s/i.test(text) && /to confirm/i.test(text)) { /* the liked text is quoted: find it, answer THAT ask */
      const q = (text.match(/[“"](.+?)[”"]?\s*$/s)?.[1] || '').slice(0, 60);
      const liked = q.length > 12 ? await c.env.DB.prepare(`SELECT body, rental_id FROM outbound_texts WHERE user_id = ? AND instr(body, ?) > 0 ORDER BY created_at DESC LIMIT 1`).bind(user.id, q).first<{ body: string; rental_id: string | null }>().catch(() => null) : null;
      if (liked) await handoffText(c.env, user, '👍', '', liked).catch(() => false); } /* a 👍 on a confirm ask = the confirmation */
    return c.json({ ok: true, tap: true }); } /* 'Liked "…"' = a tapback, not a message */
  const kw = text.toUpperCase().replace(/[^A-Z ]/g, '').trim();
  const pairM = text.match(/log me in\W*([A-Za-z0-9]{6})\s*$/i); /* the computer's QR: "OK, log me in · K7Q2XM" */
  const paired = pairM && /^\+1\d{10}$/.test(phone) ? await approvePair(c.env, pairM[1], phone) : false;
  const pNext = pairM ? await pairNext(c.env, pairM[1]) : undefined; /* where they were when they tapped Text to log in */
  if (paired) await logEvent(c.env.DB, 'login.pair', { user: user?.id ?? null, data: { via: sms ? 'sms' : 'text' } });
  if (!user) {
    await logEvent(c.env.DB, 'text.in_unknown', { data: { from: phone, body: text.slice(0, 500) } });
    if (!/^\+1\d{10}$/.test(phone) || kw === 'STOP' || kw === 'HELP') return c.json({ ok: true, unknown: true });
    if (isSpam(phone, text)) { await logEvent(c.env.DB, 'text.spam', { data: { from: phone } }); return c.json({ ok: true, spam: true }); } /* marketing blasts: no account, no reply */
    /* a new person texting first (gift card button, Text Lendo bar): they're in — account by phone, texted login link */
    const nu = await ensureUser(c.env.DB, phone);
    await c.env.DB.prepare('UPDATE users SET replied = 1, android = ? WHERE id = ?').bind(sms ? 1 : 0, nu.id).run(); await c.env.DB.prepare('UPDATE users SET sms_ok = 1 WHERE id = ?').bind(nu.id).run().catch(() => 0); await logEvent(c.env.DB, 'sms.optin', { user: nu.id, data: { via: 'texted Lendo first' } }); nu.replied = 1; if (sms) (nu as any).android = 1;
    await logEvent(c.env.DB, 'user.signup', { user: nu.id, data: { via: 'text' } });
    const gift = /\$5|gift/i.test(text), giftVar = /off rental/i.test(text) ? 'a' : 'b'; /* A/B: "$5 off rental" vs "$5 gift card" */
    if (gift) await logEvent(c.env.DB, 'ab.gift5', { user: nu.id, data: { ev: 'claim', var: giftVar, via: 'text' } });
    if (gift) await c.env.DB.prepare('UPDATE users SET promo_cents = 500, promo_claimed_at = ? WHERE id = ? AND promo_claimed_at IS NULL').bind(Date.now(), nu.id).run();
    const rq = await rentAsk(c.env, text);
    const link = await loginLink(c.env, phone, rq?.next || pNext);
    /* no link in Lendo's first iMessage (Linq rule: links in a first message hurt the line); the SMS line (Android) keeps the Terms address */
    const TERMS = sms ? ` · by continuing you agree to the Terms ${c.env.APP_URL.replace(/^https?:\/\//, '')}/terms` : ' · by continuing you agree to Lendo’s Terms';
    await logEvent(c.env.DB, 'terms.shown', { user: nu.id, data: { via: 'welcome text' } });
    const LEGAL = ` · Lendo texts cover logins, rentals and alerts you turn on · msg frequency varies · msg & data rates may apply · reply HELP for help, STOP to opt out${TERMS}`;
    if (rq) { await textUser(c.env, nu, `Welcome! Finish renting the ${rq.name} here: ${link}${LEGAL}`, 'login'); return c.json({ ok: true, rent: rq.id }); }
    /* they came from a page (login button, listing, renting): the page logs itself in — no question, nothing to answer; back to what they were doing (Scott, 11/29) */
    /* mid-listing (Scott, 12/5): keep them on the job — a short "go back" now (pairedReply), the welcome once the item is posted (welcomePosted in create-listing.ts) */
    const listing = !!pNext && pNext.startsWith('/list');
    if (paired && listing) await logEvent(c.env.DB, 'signup.welcome_due', { user: nu.id });
    if (paired) { await textUser(c.env, nu, pairedReply(listing, sms, LEGAL), 'login'); await logEvent(c.env.DB, 'signup.step', { user: nu.id, data: { step: 'paired' } }); return c.json({ ok: true, paired: true, welcomed: true }); } /* mid-rent: the link can't wait for the 3 taps */
    /* 3-tap signup (Scott, 11/28): OK → neighborhood → contact card → 👍 link. Three replies = past Apple's unknown-sender filter + Linq's 3-reply target; no link until the end */
    const giftLine = gift ? (giftVar === 'a' ? '$5 off your first rental of an item $15/day+ is on · ' : 'Your $5 gift card is on your first rental of an item $15/day+ · ') : '';
    await textUser(c.env, nu, `Welcome! ${giftLine}${THING_Q}${LEGAL}`, 'login');
    await logEvent(c.env.DB, 'signup.step', { user: nu.id, data: { step: 'hood' } });
    if (!gift && FIND_RE.test(text)) return handleText(c, nu, text, 'text'); /* "Hi! I need a ladder" → matches */
    return c.json({ ok: true, welcomed: true });
  }
  /* the login page's button ("OK, log me in") or someone just asking to get in → a login link, every time */
  if (paired) return c.json({ ok: true, paired: true }); /* the computer logs itself in; no link, no reply (Scott, 11/25) */
  if (/^(OK )?(LOG ME IN|LOG IN|LOGIN|SIGN IN|SIGN ME IN)[A-Z ]*$/.test(kw)) {
    await textUser(c.env, user, `👍 ${await loginLink(c.env, phone, pNext)}`, 'login'); await logEvent(c.env.DB, 'login.text', { user: user.id, data: { via: sms ? 'sms' : 'text' } });
    return c.json({ ok: true, login: true });
  }
  { const rq = await rentAsk(c.env, text); /* a member who was logged out tapped Rent on an item page */
    if (rq) { await textUser(c.env, user, `Finish renting the ${rq.name} here: ${await loginLink(c.env, phone, rq.next)}`, 'login'); return c.json({ ok: true, rent: rq.id }); } }
  if (/\$5|gift card/i.test(text) && text.length < 40) { /* already a member, tapped the gift button again */
    if (!user.promo_claimed_at) await c.env.DB.prepare('UPDATE users SET promo_cents = 500, promo_claimed_at = ? WHERE id = ?').bind(Date.now(), user.id).run();
    await textUser(c.env, user, `${user.promo_claimed_at ? 'Your $5 gift card is already on this number' : 'Your $5 gift card is on your first rental of an item $15/day+'}: ${await loginLink(c.env, phone)} · Reply OK to confirm`, 'login');
    return c.json({ ok: true });
  }
  return handleText(c, user, text, 'text');
}

// One brain for everything a person sends Lendo — by text or typed in the web inbox.
const FIND_RE = /^\s*(i\s+)?(rent|need|looking for|anyone have|anybody have|does anyone have|who has|find|borrow|want to rent|wanna rent)\b/i;

/* short acknowledgements: answer whoever spoke last (see handleText) */
const ACK_RE = /^\W*(ok(ay)?|k+|kk|got it|gotcha|thanks?( you)?( so much)?|thx|ty|tysm|cool|great|perfect|awesome|nice|sounds good|sg|will do|np|no problem|you bet|👍|👌|🙏|✅)\W*$/i;
export const THING_Q = 'What’s 1 thing you might rent or rent out? Type it or IDK';
export const CARD_Q = 'Tap card above so texts reach you · reply Y when saved';
/* signup taps 2 and 3, read off the last Lendo text (like the OK acks). Returns a response, or null to handle the text as usual */
async function signupStep(c: Context<{ Bindings: Env; Variables: Vars }>, user: User, text: string, kw: string) {
  if (/^(STOP|UNSUBSCRIBE|CANCEL|HELP|START)$/.test(kw)) return null;
  const last = (await c.env.DB.prepare(`SELECT body FROM outbound_texts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`).bind(user.id).first<{ body: string }>().catch(() => null))?.body || '';
  const done = async () => { await textUser(c.env, user, `👍 ${await loginLink(c.env, user.phone)}`, 'login'); await logEvent(c.env.DB, 'signup.step', { user: user.id, data: { step: 'done' } }); return c.json({ ok: true, signup: 'done' }); };
  if (last.includes(THING_Q) && text.length <= 160) {
    /* any answer moves on, IDK included; the answer is kept for later (what they might rent or list) */
    await logEvent(c.env.DB, 'signup.thing', { user: user.id, data: { text: text.slice(0, 160), idk: /^\W*(idk|i don'?t know|dunno|not sure|no idea|nothing|\?)\W*$/i.test(text) } });
    await logEvent(c.env.DB, 'signup.step', { user: user.id, data: { step: 'card' } });
    if (linqOn(c.env) && !(user as any).android) {
      const r = await linqShareCard(c.env, user.phone);
      await logEvent(c.env.DB, r.ok ? 'linq.card' : 'linq.card_failed', { user: user.id, data: r.error ? { err: r.error } : undefined });
      if (r.ok) { await textUser(c.env, user, CARD_Q, 'login'); return c.json({ ok: true, signup: 'card' }); }
    }
    return done(); /* no card to save (Android / card not set up): straight to the end */
  }
  if (last.includes(CARD_Q) && /^\W*(y|yes|yep|yeah|ya|saved|done|ok|okay|k|👍)\W*$/i.test(text)) return done();
  return null;
}

/* You answer whoever spoke last (Scott, 11/28): the other person's relayed words are Lendo's last text, or came in the last 15 min
   with no Lendo ask since → that chat's rental (still open, this person a party). Else null: the reply is for Lendo */
const OPEN: Rental['status'][] = ['inquiry', 'requested', 'held', 'confirmed', 'picked_up', 'returned'];
async function replyingTo(env: Env, user: User): Promise<Rental | null> {
  const two = (await env.DB.prepare(`SELECT body, category, rental_id, created_at FROM outbound_texts WHERE user_id = ? ORDER BY created_at DESC LIMIT 2`).bind(user.id).all<{ body: string; category: string; rental_id: string | null; created_at: number }>().catch(() => ({ results: [] as { body: string; category: string; rental_id: string | null; created_at: number }[] }))).results;
  const hit = two[0]?.category === 'chat' ? two[0] : two[1]?.category === 'chat' && Date.now() - two[1].created_at < 15 * 60000 && !/\breply\b|👍 this/i.test(two[0]?.body || '') ? two[1] : null;
  if (!hit?.rental_id) return null;
  const r = await rentalById(env.DB, hit.rental_id).catch(() => null);
  return r && (r.owner_id === user.id || r.renter_id === user.id) && OPEN.includes(r.status) ? r : null;
}

export async function handleText(c: Context<{ Bindings: Env; Variables: Vars }>, user: User, text: string, via: 'text' | 'web') {
  let kw = text.toUpperCase().replace(/[^A-Z ]/g, '').trim();
  /* soft opt-outs (Linq only blocks exact keywords; Lendo must catch the rest) → same as STOP */
  if (text.length < 60 && /^\W*(please\s+)?(stop|quit|no more)\s+(texting|messaging|texts|messages)\b|\b(don'?t|do not)\s+(text|message)\s+me\b|\bunsubscribe me\b|\bleave me alone\b|\bremove (me|my number)\b|\bwrong number\b/i.test(text)) kw = 'STOP';
  await c.env.DB.prepare('INSERT INTO inbound_texts (id, user_id, body, via, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), user.id, text.slice(0, 500), via, Date.now()).run().catch(() => {});
  if (!user.replied && via === 'text') { await c.env.DB.prepare('UPDATE users SET replied = 1 WHERE id = ?').bind(user.id).run(); user.replied = 1; }
  if (via === 'text') await unpauseTexted(c.env.DB, user.id).catch(() => 0);
  if (via === 'text') { const st = await signupStep(c, user, text, kw); if (st) return st; }
  /* contact card: after their reply, up to 3 times, at most once a day, iMessage line only (Linq: share once a day until saved; no way to know they saved it) */
  if (via === 'text' && linqOn(c.env) && !(user as any).android) c.executionCtx.waitUntil((async () => {
    await new Promise(r => setTimeout(r, 4000)); /* after Lendo's answer to this text, so the chat has an outbound first */
    const k = await c.env.DB.prepare(`SELECT COUNT(*) n, MAX(at) t FROM events WHERE kind = 'linq.card' AND user_id = ?`).bind(user.id).first<{ n: number; t: number | null }>().catch(() => null);
    if ((k?.n || 0) >= 3 || (k?.t && Date.now() - k.t < 86400e3)) return;
    const r = await linqShareCard(c.env, user.phone);
    await logEvent(c.env.DB, r.ok ? 'linq.card' : 'linq.card_failed', { user: user.id, data: r.error ? { err: r.error } : undefined });
  })().catch(() => {}));
  /* texting Lendo turns rental texts on (documented opt-in method 2 at lendo.co/sms) — but never after STOP, which has its own START */
  if (via === 'text' && user.sms_ok === 0 && user.texts && !/^(STOP|UNSUBSCRIBE|CANCEL|END|QUIT|STOPALL)$/.test(kw)) { await c.env.DB.prepare('UPDATE users SET sms_ok = 1 WHERE id = ?').bind(user.id).run().catch(() => 0); user.sms_ok = 1; await logEvent(c.env.DB, 'sms.optin', { user: user.id, data: { via: 'texted Lendo', body: text.slice(0, 60) } }); }
  /* handoff (Scott, 11/28): time confirmed / another requested / pickup-day Y — before the plain OK acks and before anything is relayed */
  if (via === 'text' && await handoffText(c.env, user, text, kw)) return c.json({ ok: true, handoff: true });
  /* Who a short reply is for (Scott, 11/28: an OK to Lendo landed in the chat with Jeff). One rule: you answer whoever spoke last.
     Lendo's own text was last → "ok", "thanks", "got it", 👍 are for Lendo: taken quietly, never passed to the other person.
     The other person's words were last (a relayed chat text, or one in the last 15 min with no Lendo ask since) → it goes to them, like any reply */
  const chatR = await replyingTo(c.env, user); /* the rental whose other person spoke last, or null */
  if (via === 'text' && ACK_RE.test(text)) {
    if (!chatR) { await logEvent(c.env.DB, 'text.ack', { user: user.id, data: { via, text: text.slice(0, 20) } }); return c.json({ ok: true, ack: true }); }
  }
  if (kw === 'STOP' || kw === 'UNSUBSCRIBE' || kw === 'CANCEL') {
    /* Twilio (SMS) sends its own STOP confirmation; the iMessage line needs one from Lendo */
    /* a lone "cancel" is a carrier opt-out word: honor it, but if they have a rental, say how to cancel that instead */
    const rc = kw === 'CANCEL' ? await activeRentalFor(c.env, user.id).catch(() => null) : null;
    if (via === 'text' && !(user as any).android) await textUser(c.env, user, `Lendo: you're unsubscribed and won't get more texts. Reply START to resubscribe${rc ? ` · To cancel your rental instead: ${c.env.APP_URL}/r/${rc.id}` : ''}`, 'rental').catch(() => null);
    await c.env.DB.prepare('UPDATE users SET texts = 0, nudges = 0 WHERE id = ?').bind(user.id).run();
    return c.json({ ok: true });
  }
  if (kw === 'START' || kw === 'UNSTOP') {
    await c.env.DB.prepare('UPDATE users SET texts = 1 WHERE id = ?').bind(user.id).run();
    await textUser(c.env, { ...user, texts: 1 }, `Lendo: you're opted in to rental texts (logins, rental updates, alerts you turn on). Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out`, 'rental');
    return c.json({ ok: true });
  }
  if (kw === 'STOP NUDGES' || kw === 'NO NUDGES') {
    await c.env.DB.prepare('UPDATE users SET nudges = 0 WHERE id = ?').bind(user.id).run();
    await textUser(c.env, user, `Got it — no more listing tips. You'll still get rental and money texts.`, 'rental');
    return c.json({ ok: true });
  }
  if (kw === 'ALERTS OFF' || kw === 'STOP ALERTS' || kw === 'NO ALERTS') {
    await turnOff(c.env, user);
    await textUser(c.env, user, `Alerts off. Turn any back on at ${c.env.APP_URL}/alerts`, 'rental');
    return c.json({ ok: true });
  }
  if (kw === 'SKIP') { await textUser(c.env, user, `Ok — the customer can text you to set a time`, 'rental');
    const sk = await c.env.DB.prepare(`SELECT * FROM rentals WHERE owner_id = ? AND status = 'confirmed' ORDER BY updated_at DESC LIMIT 1`).bind(user.id).first<Rental>();
    if (sk) await payoutAsk(c.env, sk); /* handoff left to the customer: settled enough to ask where the money goes */
    if (sk && !sk.pickup_time) await timeChase(c.env, sk); /* the customer is asked for a time now */
    return c.json({ ok: true }); }
  if (kw === 'LIST') { await textUser(c.env, user, `Point, tap, done: ${c.env.APP_URL}/list`, 'nudge'); return c.json({ ok: true }); }
  if (kw === 'HELP') { await textUser(c.env, user, `Lendo: neighbor-to-neighbor rentals. Reply YES/NO to a request. Help: ${c.env.APP_URL}/terms · Your rentals: ${c.env.APP_URL}/rentals · Msg & data rates may apply · Reply STOP to opt out`, 'rental'); return c.json({ ok: true }); }

  // a parked plain-English action (price change, cancel) waiting for YES wins over an owner's pending request
  if ((kw === 'YES' || kw === 'Y' || kw === 'NO' || kw === 'N') && await answerPending(c.env, user, kw.startsWith('Y'))) return c.json({ ok: true });
  /* "YES 6pm" (Scott, 11/27 option B): the owner's YES carries the pickup time; return is the same time on the back day.
     A 4-character code that matches a waiting request still wins ("YES 1a2b") */
  let yesTime: string | null = null;
  { const tm = text.trim().match(/^(yes|y)\s+(.+)$/i), t = tm ? parseHM(tm[2]) : null;
    if (t) { const codeHit = /^[a-z0-9]{4}$/i.test(tm![2].trim()) && (await c.env.DB.prepare(`SELECT id FROM rentals WHERE owner_id = ? AND status = 'held'`).bind(user.id).all<{ id: string }>()).results.some(x => x.id.slice(-4).toLowerCase() === tm![2].trim().toLowerCase());
      if (!codeHit) { yesTime = t; text = 'YES'; kw = 'YES'; } } }
  const coded = text.trim().match(/^(yes|y|no|n)\s+#?([a-z0-9]{4})$/i);
  if (coded || kw === 'YES' || kw === 'Y' || kw === 'ACCEPT' || kw === 'NO' || kw === 'N' || kw === 'PASS' || kw === 'DECLINE') {
    const kw2 = coded ? coded[1].toUpperCase() : kw; /* eslint-disable-line */
    let held = coded
      ? (await c.env.DB.prepare(`SELECT * FROM rentals WHERE owner_id = ? AND status = 'held' ORDER BY created_at DESC`).bind(user.id).all<Rental>()).results.find(x => x.id.slice(-4).toLowerCase() === coded[2].toLowerCase()) ?? null
      : await c.env.DB.prepare(`SELECT * FROM rentals WHERE owner_id = ? AND status = 'held' ORDER BY created_at DESC LIMIT 1`).bind(user.id).first<Rental>();
    if (held) {
      const yes = kw2.startsWith('Y') || kw2 === 'ACCEPT';
      /* add-ons: a plain YES/NO (no code) answers every request from this customer for the same days; "YES 1a2b" answers just that one */
      let sibs = coded ? [] : await heldTogether(c.env, held);
      let one = false; /* answered together → one charge for the total, when the card allows (stripe.ts); else each hold is charged as before */
      if (yes && sibs.length && await chargeTogether(c.env, [held, ...sibs])) { one = true; held = (await rentalById(c.env.DB, held.id)) || held; sibs = (await Promise.all(sibs.map(x => rentalById(c.env.DB, x.id)))).filter((x): x is Rental => !!x); }
      if (yes && yesTime) { for (const x of [held, ...sibs]) await c.env.DB.prepare('UPDATE rentals SET pickup_time = ?, return_time = ? WHERE id = ?').bind(yesTime, yesTime, x.id).run();
        held = { ...held, pickup_time: yesTime, return_time: yesTime } as Rental; await logEvent(c.env.DB, 'rental.pickup_time', { user: user.id, rental: held.id, data: { t: yesTime, via: 'yes text' } }); }
      if (yes) { const ok = await accept(c.env, held, undefined, sibs.length ? 'customer' : undefined); if (!ok) await textUser(c.env, user, `Couldn't confirm that one — open it here: ${c.env.APP_URL}/r/${held.id}`, 'rental', held.id); }
      else await decline(c.env, held, 'declined', sibs.length > 0);
      if (sibs.length) {
        const cust = await userById(c.env.DB, held.renter_id), done: string[] = [], failed: string[] = []; let paid = 0, sibHolds = 0;
        for (const x of sibs) {
          const nm = (await c.env.DB.prepare('SELECT name FROM listings WHERE id = ?').bind(x.listing_id).first<{ name: string }>())?.name || 'item';
          const ok = yes ? await accept(c.env, x, undefined, true) : await decline(c.env, x, 'declined', true);
          if (ok) { done.push(nm); paid += x.total_cents; sibHolds += x.deposit_cents || 0; } else failed.push(nm);
        }
        await logEvent(c.env.DB, 'rental.answer_all', { user: user.id, rental: held.id, data: { yes, n: sibs.length + 1, failed: failed.length, one } });
        const own = (user.name || 'The owner').split(' ')[0];
        if (cust) {
          const h1 = (await rentalById(c.env.DB, held.id)) || held, mainOk = h1.status === 'confirmed';
          const mainNm = (await c.env.DB.prepare('SELECT name FROM listings WHERE id = ?').bind(held.listing_id).first<{ name: string }>())?.name || 'item';
          const names = [...(mainOk || !yes ? [mainNm] : []), ...done], tot = (mainOk ? h1.total_cents : 0) + paid;
          const holds = (mainOk ? h1.deposit_cents || 0 : 0) + sibHolds;
          const ownU = await userById(c.env.DB, user.id), spot = h1.meet_spot || (ownU?.pickup_spots ? (JSON.parse(ownU.pickup_spots) as string[]).join(' or ') : ''); /* midway spot wins (12/9) */
          if (yes && names.length) await textUser(c.env, cust, `${own} said yes to all ${names.length}: ${names.join(', ')} · ${tot > 0 ? money(tot) + ' paid' + (one ? ', one charge' : '') : 'free'} · pickup ${fmtDay(held.start_day)}${yesTime ? ' ' + hm12(yesTime) : ''}${spot ? ' at ' + spot : ''}${yesTime ? '' : ` (time coming from ${own})`}${holds > 0 ? ` · ${money(holds)} in holds (not charges) at pickup, off after an on-time return` : ''}${one ? ' · the earlier holds drop off your card in a few days' : ''} ${c.env.APP_URL}/rentals`, 'money', held.id);
          else if (!yes && done.length) await textUser(c.env, cust, `${own} can't do: ${[mainNm, ...done].join(', ')} · nothing charged`, 'rental', held.id);
        }
        if (failed.length) await textUser(c.env, user, `Couldn't ${yes ? 'confirm' : 'pass on'} ${failed.join(', ')} — open ${c.env.APP_URL}/rentals`, 'rental', held.id);
      }
      return c.json({ ok: true });
    }
    // no pending rental request → an extension waiting for this owner?
    const hx = await heldExtForOwner(c.env, user.id);
    if (hx) { if (kw.startsWith('Y') || kw === 'ACCEPT') await acceptExt(c.env, hx); else await declineExt(c.env, hx, 'declined'); return c.json({ ok: true }); }
    /* "YES 1a2b" / "NO 1a2b" for a request that's already answered (e.g. the YES button in the request email tapped later):
       say where it stands; never relay the code into the chat (Scott, 11/28) */
    if (coded) {
      const old = (await c.env.DB.prepare(`SELECT * FROM rentals WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50`).bind(user.id).all<Rental>()).results.find(x => x.id.slice(-4).toLowerCase() === coded[2].toLowerCase());
      if (old) {
        const nm = (await c.env.DB.prepare('SELECT short_name, name FROM listings WHERE id = ?').bind(old.listing_id).first<{ short_name: string | null; name: string }>()), item = nm?.short_name || nm?.name || 'item';
        const cust = firstName((await userById(c.env.DB, old.renter_id))?.name || 'The customer');
        const where = old.status === 'confirmed' ? `already a yes · ${cust} picks up ${fmtDay(old.start_day)}` : old.status === 'picked_up' ? `${cust} already has it` : old.status === 'returned' || old.status === 'closed' ? 'already done' : 'already closed';
        await logEvent(c.env.DB, 'text.answered_already', { user: user.id, rental: old.id, data: { text: text.slice(0, 40), status: old.status } });
        await textUser(c.env, user, `${item}: ${where} ${c.env.APP_URL}/r/${old.id}`, 'rental', old.id);
        return c.json({ ok: true });
      }
    }
    // no pending request → fall through to relay
  }

  /* a bare greeting ("hi", "hey", "test") is for Lendo, never relayed to the other person in a rental (Scott, 11/28) */
  if (/^\W*(hi+|hey+|hello+|yo|sup|hiya|howdy|test(ing)?|👋)\W*$/i.test(text)) {
    const rr = await activeRentalFor(c.env, user.id);
    await textUser(c.env, user, rr ? `👋 Your rentals: ${c.env.APP_URL}/rentals · text a question here anytime` : `👋 What are you looking for? Text it, like "need a drill" · ${c.env.APP_URL}/`, 'rental');
    return c.json({ ok: true, hi: true });
  }
  /* a reply to the other person's words is about THAT rental, never a guess across someone's rentals (Scott 12/11: "For sunglasses ok" got the help text) */
  const r = chatR || await activeRentalFor(c.env, user.id);
  if (kw !== 'HERE' && kw !== 'IM HERE' && text.length > 1 && c.env.ANTHROPIC_API_KEY) {
    const ctx = await intentContext(c.env, user, r);
    /* "rent a speaker", "need a drill" = a search, never words for the other person in a rental */
    const looking = FIND_RE.test(text);
    const intent = await parseIntent(c.env, user, text, looking ? { ...ctx, rental: null, role: null, item: null, other: null } : ctx);
    /* unclear words right after the other person spoke = a reply to them: relayed below, not the help text */
    if (intent && !(chatR && intent.action === 'help') && await actOn(c.env, user, intent, ctx, text, via)) return c.json({ ok: true });
  }
  // a newer pre-rental question thread wins for plain replies (unless they're answering the other person's words)
  const q = chatR ? null : await activeRentalFor(c.env, user.id, ['inquiry']);
  const tgt = q && (!r || q.updated_at > r.updated_at) ? q : r;
  if (!tgt) {
    await textUser(c.env, user, `No active rental on this number. Browse: ${c.env.APP_URL}/`, 'rental');
    return c.json({ ok: true });
  }
  if (r && (kw === 'HERE' || kw === 'IM HERE')) { await relay(c.env, r, user, "I'm here", 'text'); return c.json({ ok: true }); }
  if (tgt.status === 'inquiry') await c.env.DB.prepare('UPDATE rentals SET updated_at = ? WHERE id = ?').bind(Date.now(), tgt.id).run();
  if (text && tgt.id === r?.id && await statusBackstop(c.env, user, await intentContext(c.env, user, r), text)) return c.json({ ok: true });
  /* a bare YES / NO / OK with nothing waiting is for Lendo, never relayed as chat ("Jeff: YES", Scott 11/28) */
  if (/^\W*(yes|y|no|n)\W*$/i.test(text)) { await logEvent(c.env.DB, 'text.bare_answer', { user: user.id, rental: tgt.id, data: { text } }); await textUser(c.env, user, `Nothing waiting on a YES or NO right now · ${c.env.APP_URL}/r/${tgt.id}`, 'rental', tgt.id); return c.json({ ok: true }); }
  if (text) await relay(c.env, tgt, user, text.slice(0, 500), 'text');
  return c.json({ ok: true });
}

/* The reply to someone whose first text came from a page's "Text OK to Lendo" button: one plain instruction and nothing else
   (Scott, 12/16: a first-time tester didn't know where to go from Messages; "back to your listing" didn't read as an instruction).
   iMessage: no legal line — it sits under the button they tapped, and the carrier confirmation rule is for SMS. The SMS line keeps it */
export function pairedReply(listing: boolean, sms: boolean, legal: string): string {
  const where = sms ? 'your browser' : 'Safari';
  return `${listing ? '✓ Got it' : '✓ Welcome to Lendo'}. Now go back to ${where}${sms ? legal : ''}`;
}
