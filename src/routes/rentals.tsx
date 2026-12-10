import { PIN_I, CLOCK_I, LOCK_I, CAL_I } from '../lib/icons';
import { sendInvites } from '../lib/invite';
import { backLine } from '../lib/shortname';
import { confirmTime, rentalIcs, spotOf } from '../lib/handoff';
import { shortOf } from '../lib/shortname';
import { Avatar } from '../lib/userphoto';
import { Hono } from 'hono';
import { logEvent, logErr } from '../lib/log';
import { askedMidway, midwayFor } from './meetup';
import { CHAT_SVG, CHEV_SVG, SEND_SVG, X_SVG } from '../lib/icons';
import { hm12 } from '../lib/rentals';
import { localToday, tzFor } from '../lib/util';
import { shortName } from '../lib/util';
import { handleText } from './webhooks';
import { acceptExt, askExtension, declineExt, extById, extendableDays, extPrice, EXT_MAX_DAYS, openExt } from '../lib/extend';
import { Grade, GRADES, isGrade } from '../lib/grade';
import { raw } from 'hono/html';
import type { Env, Listing, Rental, User, Vars } from '../lib/env';
import type { Context } from 'hono';
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
import { Layout } from '../pages/layout';
import { createFlag, Flag, FLAGGABLE, type FlagKind } from '../lib/flags';
import { requireUser } from '../lib/auth';
import { addMessage, busyDays, firstPhotos, listingById, photosFor, rentalById, userById } from '../lib/db';
import { id, money, now, daysBetween, dayStr, addDays, fmtRange, rentFor, firstName, fmtDay, backDay } from '../lib/util';
import { cardSetupUrl, cashOut, cashQuote, CASH_FEE_CENTS, CASH_FREE_CENTS, createCheckout, connectOnboardingUrl, flushPendingPayouts, payoutsReady, payoutWaiting, stripe } from '../lib/stripe';
import { HIGH_CENTS, holdFor } from '../lib/value';
import { canOpen, claimFor, isOpen, openClaim, turn } from '../lib/claims';
import { lateInfo, lateWaived } from '../lib/late';
import { payoutOf, quote, taxRateFor, creditOk } from '../lib/money';
import { selfMigrate } from '../lib/migrate';
import { creditLeft, voipBlocked } from '../lib/credit';
import { accept, allGood, decline, customerCancel, holdDeposit, markHeld, pickedUp, rate, relay, returned } from '../lib/rentals';
import { smsHref, textsPaused, textUser } from '../lib/blooio';

export const rentals = new Hono<{ Bindings: Env; Variables: Vars }>();

// ---------- Request → Stripe Checkout ----------
rentals.post('/i/:id/rent', async (c) => {
  const u = c.get('user');
  const lid = c.req.param('id');
  const f = await c.req.parseBody();
  const start = String(f.start || ''), end = String(f.end || '');
  if (!u) return c.redirect('/login?next=' + encodeURIComponent(`/i/${lid}` + (/^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) ? `?start=${start}&end=${addDays(end, 1)}` : '')));
  const it = await listingById(c.env.DB, lid);
  if ((it as any)?.demo) return c.redirect('/i/' + c.req.param('id'));
  if (!it || it.status !== 'live') return c.notFound();
  if (it.owner_id === u.id) return c.text("That's your own listing.", 400);
  const today = localToday(it.lng);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start < today || end < start || daysBetween(start, end) > 60) return c.text('Pick valid days.', 400);
  const busy = await busyDays(c.env.DB, it.id, start, end);
  if (busy.size) return c.text('Some of those days just got booked. Pick again.', 409);
  const days = daysBetween(start, end);
  const rent = rentFor(days, it.price_cents, it.week_cents);
  const rid = id('r');
  const t = now();
  // promo credit ($5 phone bar, or $10 from the list-10 promo): used once, off the rent only. Tax is on the rent after credit; Lendo's fee comes out of the owner's payout
  /* guards (fraud review 11/30, src/lib/credit.ts): a late cancel uses the credit up; no credit for VoIP numbers; one per card (checked when the card arrives, webhooks.ts) */
  const left = creditOk(it.price_cents) ? await creditLeft(c.env, u) : 0;
  const credit = left && !(await voipBlocked(c.env, u)) ? left : 0;
  const rate = taxRateFor(it.lat, it.lng);
  const q = quote(c.env, rent, credit, rate);
  const ins = () => c.env.DB.prepare(`INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, credit_cents, tax_cents, tax_rate, payout_cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(rid, it.id, it.owner_id, u.id, start, end, days, q.rent, q.fee, q.total, q.credit, q.tax, rate, q.payout, 'requested', t, t).run();
  /* right after a deploy the tax columns may not exist yet (cron migrates every 5 min) → migrate now and retry */
  try { await ins(); } catch { await selfMigrate(c.env); await ins(); }
  /* every rental: a deposit hold at pickup for the item's value, set by AI in the background ~1h after listing (value.ts). The request never waits on the AI: no value yet → an estimate from the daily price. The card is saved at checkout for the hold */
  /* $0 items (free lend, Scott 11/27): no card hold, no charge, no checkout */
  const free = it.price_cents <= 0;
  const val = free ? { cents: 0, src: 'free', capped: false } : await holdFor(c.env, it);
  await c.env.DB.prepare(`UPDATE rentals SET deposit_cents = ?, deposit_status = ? WHERE id = ?`).bind(val.cents, free ? null : 'due', rid).run();
  await logEvent(c.env.DB, 'rental.deposit_set', { user: u.id, rental: rid, listing: it.id, cents: val.cents, data: { src: val.src, capped: val.capped } });
  /* "Request meet midway" (item page): find the spot now, so the owner's request text and the rental page say it (Brendan, 12/9) */
  const from = String(f.from || '').trim().slice(0, 80);
  if (from.length >= 3) await logEvent(c.env.DB, 'rental.midway', { user: u.id, rental: rid, listing: it.id, data: { from } });
  const mid = from.length >= 3 ? midwayFor(c.env, rid, from).catch(e => logErr(c.env.DB, 'midway', e, { rental: rid })) : null;
  if (free) { await mid; await markHeld(c.env, (await rentalById(c.env.DB, rid))!, null, null); return c.redirect(`/r/${rid}?paid=1`); }
  const r = (await rentalById(c.env.DB, rid))!;
  const url = await createCheckout(c.env, r, it, u);
  if (url) { if (mid) c.executionCtx.waitUntil(mid); return c.redirect(url, 303); }
  // dev mode (no Stripe key): pretend the card was authorized
  await mid;
  await markHeld(c.env, (await rentalById(c.env.DB, rid))!, null, null);
  return c.redirect(`/r/${rid}?paid=1`);
});

// ---------- Rental page ----------
/* older chat notes said who to wait for at that moment ("waiting for Scott", "set a pickup time") and read wrong later: drop those tails (12/9) */
const sysT = (b: string) => b.replace(/ · card held · waiting for [^·]+$/, ' · card held').replace(/ · set a pickup time$/, '');
// Community agreement: the customer's promise to the owner (prototype "Your promise to …"), signed before pickup
const PROMISES = (owner: string, dep?: string, back = 'clean') => [
  `I’ll be on time. If I’m running late, I’ll text ${owner}`,
  `I’ll treat it like my neighbor’s and bring it back ${back} and working. If I break or lose it, I’ll pay to fix or replace it${dep ? `, up to the ${dep} hold on my card. If ${owner} and I disagree, Lendo’s AI decides from the photos and what we each say, and we both go with it` : ''}`,
  `I use it at my own risk. ${owner} and Lendo aren’t responsible if I get hurt`,
];

/* meetup timing helpers (times are "HH:MM" local to the item) */
const TIMES = Array.from({ length: 31 }, (_, i) => { const m = 7 * 60 + i * 30; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); });
const fmtHM = (t: string) => { const [h, m] = t.split(':').map(Number); return (h % 12 || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? 'am' : 'pm'); };
const timeWord = (t?: string | null) => t ? ' ' + fmtHM(t) : ''; /* no "~": the time is a real appointment (Scott, 11/28) */
const dayWord = (d: string, lng?: number | null) => { const t = localToday(lng); return d === t ? 'today' : d === addDays(t, 1) ? 'tomorrow' : d < t ? fmtDay(d) + ' (late)' : fmtDay(d); };
const nowMin = (lng?: number | null) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: tzFor(lng), hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date()); const g = (k: string) => Number(p.find(x => x.type === k)?.value || 0); return (g('hour') % 24) * 60 + g('minute'); };
/* "I'm here" shows when a meetup is due: the day has come, and if a time is set, from an hour before it */
function meetDue(day: string, time: string | null | undefined, lng?: number | null) {
  const t = localToday(lng); if (t < day) return false; if (t > day || !time) return true;
  const [h, m] = time.split(':').map(Number); return nowMin(lng) >= h * 60 + m - 60;
}

/* one chat picker everywhere: All · a person · a rental */
type ChatRow = { id: string; owner_id: string; renter_id: string; item: string; owner_name: string | null; renter_name: string | null };
const chatList = async (db: D1Database, uid: string) => (await db.prepare(`SELECT r.id, r.owner_id, r.renter_id, l.name item, o.name owner_name, n.name renter_name FROM rentals r JOIN listings l ON l.id = r.listing_id JOIN users o ON o.id = r.owner_id JOIN users n ON n.id = r.renter_id WHERE r.owner_id = ?1 OR r.renter_id = ?1 ORDER BY r.created_at DESC LIMIT 40`).bind(uid).all<ChatRow>().catch(() => ({ results: [] as ChatRow[] }))).results;
function ChatPick(p: { rows: ChatRow[]; me: string; cur: string }) {
  const who = (r: ChatRow) => r.owner_id === p.me ? { id: r.renter_id, name: firstName(r.renter_name) } : { id: r.owner_id, name: firstName(r.owner_name) };
  const people = p.rows.map(who).filter((x, i, a) => a.findIndex(y => y.id === x.id) === i);
  const O = (v: string, t: string) => <option value={v} selected={v === p.cur}>{t}</option>;
  return <div class="chatbar"><label class="chatpick"><span dangerouslySetInnerHTML={{ __html: CHAT_SVG }} /><select aria-label="Which chat" onchange="location.href=this.value">
    {O('/inbox', 'All chats')}
    {people.length ? <optgroup label="People">{people.map(x => O('/inbox?with=' + x.id, x.name))}</optgroup> : null}
    {p.rows.length ? <optgroup label="Rentals">{p.rows.map(r => O('/r/' + r.id, r.owner_id === p.me ? 'Your ' + r.item + ' · ' + who(r).name : who(r).name + '’s ' + r.item))}</optgroup> : null}
  </select></label>{raw(`<script>document.documentElement.style.setProperty('--hh',document.querySelector('.hdr').offsetHeight+'px')</script>`)}</div>;
}

rentals.get('/r/:id', requireUser, async (c) => {
  const u = c.get('user')!;
  const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.notFound();
  // opening the thread marks it read (and takes it off the profile-circle count)
  const seen = await c.env.DB.prepare(`SELECT COUNT(*) n FROM messages WHERE rental_id = ? AND sender_id IS NOT NULL AND sender_id != ? AND created_at > COALESCE((SELECT seen_at FROM thread_reads WHERE user_id = ? AND rental_id = ?), 0)`).bind(r.id, u.id, u.id, r.id).first<{ n: number }>().catch(() => null);
  await c.env.DB.prepare(`INSERT INTO thread_reads (user_id, rental_id, seen_at) VALUES (?,?,?) ON CONFLICT(user_id, rental_id) DO UPDATE SET seen_at = excluded.seen_at`).bind(u.id, r.id, Date.now()).run().catch(() => {});
  if (seen?.n && u.unread) u.unread = Math.max(0, u.unread - seen.n);
  const isOwner = u.id === r.owner_id;
  const other = (await userById(c.env.DB, isOwner ? r.renter_id : r.owner_id))!;
  const owner = isOwner ? u : other;
  const it = (await listingById(c.env.DB, r.listing_id))!;
  const cl = await claimFor(c.env, r.id);
  const late0 = r.owner_id === u.id && canOpen(r, it) === 'returned' ? lateInfo(r, it) : null;
  const late = late0 && !(await lateWaived(c.env, r.id)) ? late0 : null;
  /* deposit hold: owner opening the pickup on/after pickup day places it, so they see "OK to hand over" before letting go */
  if (isOwner && r.status === 'confirmed' && r.deposit_status === 'due' && r.start_day <= localToday(it.lng)) { try { await holdDeposit(c.env, r); Object.assign(r, await rentalById(c.env.DB, r.id)); } catch { /* cron retries */ } }
  const photos = await photosFor(c.env.DB, it.id);
  const msgs = await c.env.DB.prepare(`SELECT m.*, u.name sender_name FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.rental_id = ?1 OR (?2 != 'inquiry' AND m.rental_id IN (SELECT id FROM rentals WHERE listing_id = ?3 AND renter_id = ?4 AND status = 'inquiry')) ORDER BY m.created_at`).bind(r.id, r.status, r.listing_id, r.renter_id).all<{ id: string; sender_id: string | null; body: string; via: string; created_at: number; sender_name: string | null }>();
  const STEPS = ['Requested', 'Confirmed', 'Pickup', 'Returned'];
  const stage = r.status === 'held' || r.status === 'requested' ? 0 : r.status === 'confirmed' ? 1 : r.status === 'picked_up' ? 2 : r.status === 'returned' || r.status === 'closed' ? 3 : -1;
  const dead = ['declined', 'expired', 'canceled'].includes(r.status);
  const myRating = isOwner ? r.owner_rating : r.renter_rating;
  const spots = owner.pickup_spots ? (JSON.parse(owner.pickup_spots) as string[]) : [];
  const midway = await askedMidway(c.env, r.id);
  const fmtT = (t: number) => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const live = r.status === 'picked_up';
  const hi = live && !!c.req.query('hi'); /* just handed over: high five once */
  const xs = await c.env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(payout_cents, rent_cents)),0) rent, COALESCE(SUM(total_cents),0) total FROM rental_extensions WHERE rental_id = ? AND status = 'confirmed'`).bind(r.id).first<{ rent: number; total: number }>().catch(() => null);
  const xRent = xs?.rent || 0, xTotal = xs?.total || 0;
  const ox = live ? await openExt(c.env, r.id) : null;
  const extOk = live && !isOwner && !ox ? await extendableDays(c.env, r) : [];
  const paused = await textsPaused(c.env, u);
  const chats = await chatList(c.env.DB, u.id);
  const ev: Record<string, number> = Object.fromEntries((await c.env.DB.prepare(`SELECT kind, MIN(at) at FROM events WHERE rental_id = ? AND kind IN ('rental.confirmed','rental.picked_up','rental.returned') GROUP BY kind`).bind(r.id).all<{ kind: string; at: number }>().catch(() => ({ results: [] as { kind: string; at: number }[] }))).results.map(x => [x.kind, x.at]));
  const fmtStamp = (t: number) => new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }).replace(',', '').replace(',', '');
  const extCells = live && !isOwner && !ox ? Array.from({ length: Math.min(EXT_MAX_DAYS, Math.max(7, extOk.length + 1)) - 1 }, (_, i) => addDays(r.end_day, i + 1)) : [];
  /* "Add another from Scott · same days" (Scott, 11/25): his other items free those days; each is its own ordinary request ($5 min each) */
  const comboN = r.combo_pi ? ((await c.env.DB.prepare('SELECT COUNT(*) n FROM rentals WHERE combo_pi = ?').bind(r.combo_pi).first<{ n: number }>())?.n || 0) : 0; /* paid inside one charge for N items */
  let more: { id: string; name: string; price_cents: number; img: string }[] = [];
  if (!isOwner && (r.status === 'held' || r.status === 'confirmed')) {
    const mine = new Set((await c.env.DB.prepare(`SELECT listing_id FROM rentals WHERE renter_id = ? AND owner_id = ? AND status IN ('held','confirmed','picked_up') AND end_day >= ? AND start_day <= ?`).bind(u.id, r.owner_id, r.start_day, r.end_day).all<{ listing_id: string }>()).results.map(x => x.listing_id));
    const ls = (await c.env.DB.prepare(`SELECT id, name, price_cents, avatar_key FROM listings WHERE owner_id = ? AND status = 'live' ORDER BY created_at DESC LIMIT 30`).bind(r.owner_id).all<{ id: string; name: string; price_cents: number; avatar_key: string | null }>()).results.filter(x => !mine.has(x.id));
    const ph = await firstPhotos(c.env.DB, ls.map(x => x.id));
    for (const x of ls) { if (more.length >= 8) break; if ((await busyDays(c.env.DB, x.id, r.start_day, r.end_day)).size) continue; more.push({ id: x.id, name: x.name, price_cents: x.price_cents, img: x.avatar_key ? '/p/' + x.avatar_key : ph[x.id] ? '/c/' + ph[x.id] + '?s=200' : '' }); }
  }
  return c.html(
    <Layout title={isOwner ? 'Rental of your ' + it.name : 'Your rental'} user={u} back="/inbox" headerCenter={<span class="sp"></span>} flash={undefined} flashErr={c.req.query('needphoto') ? 'Take the handover photo first · it shows what was handed over' : undefined}>
      <ChatPick rows={chats} me={u.id} cur={'/r/' + r.id} />
      <div class="rpage">
      <div class="rcard">
        {/* 3A: compact header (who · item · dates · $) + pinned where/when strip */}
        {r.status === 'inquiry' || dead ? <a class="rhd" href={'/i/' + it.id}>
          {it.avatar_key ? <img class="cut" data-trim="1" src={'/p/' + it.avatar_key} alt="" /> : photos[0] ? <img class="cut" data-trim="1" src={'/c/' + photos[0].r2_key + '?s=200'} alt="" /> : <span class="rhd-ph"></span>}
          <div style="min-width:0"><b class="rhd-t">{it.name}</b>
            <div>{isOwner ? '' : 'from '}<span class="ownlink" onclick={`event.preventDefault();location.href='${(other as any).handle ? '/' + (other as any).handle : '/u/' + other.id}'`}>{shortName(other.name)}</span> · {r.status === 'inquiry' ? (isOwner ? 'question about your item' : 'questions before renting') : <>{fmtRange(r.start_day, r.end_day)}{dead ? <> · {isOwner ? `you earn ${money(payoutOf(r) + xRent)}` : money(r.total_cents + xTotal)}</> : null}</>}</div></div>
        </a> : null}
        {r.status !== 'inquiry' && !dead ? (() => { const nm = firstName(other.name), spot = spotOf(r, owner) + (!midway ? '' : r.meet_spot ? ' · midway' : isOwner ? ` · ${nm} asks to meet midway` : ' · you asked for midway');
          const chg = spots.length > 1 ? <u onclick="var d=document.querySelector('.rstrip');d.open=!d.open">Change</u> : null;
          const tot = money(r.total_cents + xTotal), earn = money(payoutOf(r) + xRent);
          const dep = (r.deposit_cents || 0) > 0 ? money(r.deposit_cents!) : '', dst = r.deposit_status;
          const pickNote = !dep ? null : dst === 'held' || stage >= 2 ? (isOwner ? `✓ ${dep} hold on ${nm}'s card${stage === 1 ? ' · OK to hand over' : ''}` : `✓ ${dep} hold (not a charge) on your card`) : dst === 'failed' ? null : (isOwner ? `${dep} hold goes on ${nm}'s card` : `${dep} hold on your card, like a hotel check-in, not a charge`);
          const retNote = !dep ? null : dst === 'captured' ? 'hold settled by the decision' : dst === 'released' ? `✓ ${dep} hold released` : stage === 3 && dst === 'held' ? (cl && cl.status !== 'withdrawn' ? `${dep} hold stays until the problem is decided` : `${dep} hold released within 24h`) : stage === 3 ? null : pickNote ? 'hold released after it’s back' : `${dep} hold released after it’s back`; /* the amount shows once (Scott, 11/30) */
          /* A · clean list (11/22): one size, each step's detail on its own line, promise is a step, Cancel in a footer */
          const how = stage === 1 && !r.pickup_time ? (r.time_ask ? `asked for ${fmtHM(r.time_ask)} · waiting for ${isOwner ? 'your' : nm + '’s'} YES` : isOwner ? `no time yet · text Lendo a time, like 6pm` : `no time yet · text Lendo a time that works for you`) : stage === 2 && !r.return_time ? `set a return time with ${nm} in the chat below` : null;
          const signed = !!r.promise_at, promNow = stage === 1 && !signed;
          /* who has confirmed the pickup time (handoff.ts) */
          const conf = stage !== 1 || !r.pickup_time ? null
            : isOwner ? (r.time_ask ? `${nm} requests ${fmtHM(r.time_ask)} · text YES or NO` : r.time_ok_at ? `✓ ${nm} confirmed the time` : `waiting for ${nm} to confirm the time`)
            : r.time_ok_at ? '✓ you confirmed the time' : r.time_ask ? `you asked for ${fmtHM(r.time_ask)} · waiting for ${nm}` : <button type="submit" form="timeOkForm" class="btn sm pri" style="margin:4px 0">Confirm {fmtHM(r.pickup_time)}</button>;
          const cal = stage === 1 && r.pickup_time ? <a href={`/r/${r.id}/cal.ics`} style="color:inherit">Add to calendar</a> : null;
          /* details: short neighbors share a line with " · ", longer ones get their own line (Scott, 11/29) */
          const sep = (xs: any[]) => { const ys = xs.filter(Boolean), len = (x: any) => typeof x === 'string' ? x.length : 99; /* elements (icon rows, buttons) always get their own line */ let run = 0;
            return ys.flatMap((x, k) => { if (!k || typeof x !== 'string' || typeof ys[k - 1] !== 'string') { run = len(x); return [x]; } if (run + len(x) <= 34) { run += 3 + len(x); return [' · ', x]; } run = len(x); return [<br />, x]; }); };
          /* every done step carries when it happened (events log; columns where they exist) */
          const at = (t?: number | null) => t ? <em class="rts">{fmtStamp(t)}</em> : null;
          const T = [r.held_at || r.created_at, ev['rental.confirmed'], r.promise_at, ev['rental.picked_up'], r.returned_at || ev['rental.returned']];
          const who = <u class="rwho" onclick={`location.href='${(other as any).handle ? '/' + (other as any).handle : '/u/' + other.id}'`}>{nm}</u>;
          /* pickup/return details: one icon per kind of thing — place · time · hold · calendar (Scott, 12/1, option 1 + 3's button) */
          const ic = (svg: string, x: any, grey?: boolean) => x ? <span class={'rli' + (grey ? ' g' : '')}><em class="rlic" dangerouslySetInnerHTML={{ __html: svg }} /><em class="rlt">{x}</em></span> : null;
          const place = spot ? <>{spot}{chg ? <> · {chg}</> : null}</> : chg;
          const retBtn = stage === 2 && !r.return_time ? <button type="button" class="rbtn" onclick={`var i=document.querySelector('.rdock input[name=body]');if(i){i.value='What time works to return it ${dayWord(backDay(r.end_day), it.lng)}? ';i.focus();i.scrollIntoView({block:'center'})}`}>Set return time with {nm}</button> : null;
          const tm = (x: any) => x && typeof x !== 'string' ? x : ic(CLOCK_I, x); /* a button stands on its own, no icon */
          const hold = (x: string | null) => ic(LOCK_I, x && x.replace(/^✓ /, ''), true);
          const pickRows = (all: boolean) => all ? [tm(conf || how), ic(PIN_I, place), hold(pickNote), ic(CAL_I, cal)] : [tm(conf), ic(PIN_I, place), hold(pickNote), ic(CAL_I, cal)]; /* the place always shows, Promise signed or not (Brendan, 12/9) */
          const S: [any, any[]][] = [
            [isOwner ? <>{who} asked</> : <>You asked {who}</>, stage === 0 ? [isOwner ? `you’d earn ${earn} after ${c.env.FEE_PCT}% fee` : `${tot} held on your card (not a charge)`] : []],
            [stage === 0 ? (isOwner ? 'Say YES or NO' : <>Waiting for {nm}’s YES <em class="rts">(no charge until then)</em></>) : (isOwner ? 'You said YES' : `${nm} said YES`), stage >= 1 ? [isOwner ? `you earn ${earn}` : `you paid ${tot}` + (comboN > 1 ? ` · one charge for ${comboN} items` : '')] : []],
            [signed ? (isOwner ? `${nm} signed Lendo Promise` : 'You signed Lendo Promise') : isOwner ? `${nm}’s Lendo Promise` : `Sign Lendo Promise to ${nm}`,
              []],
            [stage > 2 || r.status === 'picked_up' ? 'Picked up' : 'Pickup ' + dayWord(r.start_day, it.lng) + timeWord(r.pickup_time), stage === 1 ? pickRows(!promNow || isOwner) : [hold(pickNote)]],
            [stage === 3 ? 'Returned' : 'Return ' + dayWord(backDay(r.end_day), it.lng) + timeWord(r.return_time || r.pickup_time), stage === 2 ? [ic(PIN_I, place), r.return_time ? null : retBtn, hold(retNote)] : [hold(retNote)]],
          ];
          /* the Promise is the customer's step: the owner never waits on it or sees it until it's signed (Scott, 11/30) */
          const now = stage === 0 ? 1 : promNow && !isOwner ? 2 : stage === 1 ? 3 : stage === 2 ? 4 : 5;
          /* small, two lines, far right of the current step (Scott, 11/30) */
          const cancel = !isOwner && stage <= 1 ? <button type="submit" form="cancelForm" class="rcx">Cancel<br />{stage === 0 ? 'request' : 'rental'}</button> : null;
          return <>
            {hi ? <i hidden data-lh="five"></i> : c.req.query('paid') && r.status === 'held' ? <i hidden data-lh="fist"></i> : null}<ol class="rlist">{S.map(([t, d], i) => { if (i === 2 && isOwner && !signed) return null; const dd = sep(d); return <li class={i < now || (i === 2 && signed) ? 'done' : i === now ? 'now' : ''}><i></i><div><b>{t}</b>{i === 2 && signed ? <u class="rview" onclick="document.getElementById('promView').showModal()">View</u> : null}{i < now || (i === 2 && signed) ? at(T[i]) : null}{dd.length ? <span>{dd}</span> : null}{i === 2 && promNow && !isOwner ? <button type="button" class="rsign" onclick="document.getElementById('promSign').showModal()">✍️ Sign</button> : null}</div>{i === now ? cancel : null}</li>; })}</ol>
            {cancel && paused ? <div class="rfoot">{paused ? <a class="rpaused sms-only" href={smsHref(c.env, 'OK')}>📵 Your texts from Lendo are paused · <u>text OK</u></a> : <span></span>}</div> : null}
            {more.length ? <div class="radd"><p class="radd-h">Add another from {nm} · same days</p><div class="radd-l">{more.map(x => <a href={`/i/${x.id}?start=${r.start_day}&end=${backDay(r.end_day)}&same=1`}>{x.img ? <img class="cut" data-trim="1" src={x.img} alt="" loading="lazy" /> : <span />}<b>{x.name}</b><small>{money(x.price_cents)}/day</small></a>)}</div></div> : null}
          </>; })() : null}
        {paused && !(!isOwner && stage <= 1 && r.status !== 'inquiry' && !dead) ? <a class="hint sms-only" href={smsHref(c.env, 'OK')} style="text-align:center;color:#b3261e;font-weight:700;display:block">📵 Your texts from Lendo are paused · <u>tap to text OK</u></a> : null}
        {r.status === 'inquiry' ? (!isOwner ? <a class="btn pri full" href={'/i/' + it.id}>Rent it · {money(it.price_cents)}/day</a> : null) : dead ? <div class="flash err" style="margin:0">{r.status === 'declined' ? `${firstName(owner.name)} couldn't do those days.` : r.status === 'expired' ? 'No answer in time.' : 'Canceled.'} Nothing was charged.</div> : null}
        {!dead && (stage === 1 || stage === 2) ? (
          <details class="rstrip">
            <summary><span>📍 <b>{r.meet_spot || (spots.length === 1 ? spots[0] : 'Pick a meet spot')}</b> <span class="hint">· {stage === 1 ? 'pickup ' + dayWord(r.start_day, it.lng) + timeWord(r.pickup_time) : 'back ' + dayWord(backDay(r.end_day), it.lng) + timeWord(r.return_time || r.pickup_time)}</span></span><u>Change</u></summary>
            <div class="rstrip-in">
              {spots.length ? <form method="post" action={'/r/' + r.id + '/spot'} class="row" style="gap:6px;flex-wrap:wrap">{spots.map(sp => <button class={'btn sm' + (sp === r.meet_spot ? ' pri' : '')} name="spot" value={sp} type="submit">📍 {sp}</button>)}</form> : null}

            </div>
          </details>
        ) : null}

        {/* owner decision */}
        {isOwner && r.status === 'held' ? (
          <div class="card" style="border:2px solid var(--ink)">
            <div class="row" style="gap:8px">
              {/* phones: YES/NO open Messages with the reply typed (a real text keeps Lendo texts flowing); computers: plain buttons */}
              <a class="btn pri sms-only" style="flex:1;display:grid;place-items:center;text-decoration:none" href={smsHref(c.env, 'YES ' + r.id.slice(-4))}>💬 YES — accept</a>
              <a class="btn sms-only" style="display:grid;place-items:center;text-decoration:none" href={smsHref(c.env, 'NO ' + r.id.slice(-4))}>No</a>
              <div style="flex:1" class="web-only"><button class="btn pri full" type="submit" form="acceptForm2">YES — accept</button></div>
              <form method="post" action={'/r/' + r.id + '/decline'} class="web-only"><button class="btn" type="submit">No</button></form>
            </div>
            <div class="hint sms-only" style="margin-top:6px">Opens Messages with “YES” typed · tap Send · <button type="submit" form="acceptForm2" style="background:none;border:0;padding:0;font:inherit;color:inherit;text-decoration:underline">or accept here</button></div>
            <form method="post" action={'/r/' + r.id + '/accept'} id="acceptForm2"></form>
            <details class="disc"><summary>Give a discount</summary>
              <label class="field" style="margin-top:8px"><span>Your price for these days ($0 = free, max {money(r.rent_cents)})</span><input form="acceptForm2" name="rent" type="number" inputmode="decimal" min="0" max={(r.rent_cents / 100).toFixed(2)} step="0.01" placeholder={(r.rent_cents / 100).toFixed(0)} /></label>
              <div class="hint">Can only go down. Free = no Lendo fee</div><button class="btn pri full" type="submit" form="acceptForm2" style="margin-top:8px">Accept at this price</button>
            </details>
            <div class="hint" style="margin-top:8px"><span class="web-only">or reply YES / NO by text · </span>expires {r.expires_at ? fmtT(r.expires_at) : 'in 24h'}</div>
          </div>
        ) : null}

        {/* extend: customer picks a later return day → card hold → owner YES */}
        {ox && ox.status === 'held' ? (isOwner ? (
          <div class="card" style="border:2px solid var(--ink)">
            <b>{firstName(other.name)} wants to keep it until {fmtDay(backDay(ox.new_end))} · you'd earn {money(payoutOf(ox))} more</b>
            <div class="row" style="margin-top:10px;gap:8px">
              <a class="btn pri sms-only" style="flex:1;display:grid;place-items:center;text-decoration:none" href={smsHref(c.env, 'YES')}>💬 YES</a>
              <form method="post" action={`/r/${r.id}/ext/${ox.id}/accept`} style="flex:1" class="web-only"><button class="btn pri full" type="submit">YES</button></form>
              <form method="post" action={`/r/${r.id}/ext/${ox.id}/decline`}><button class="btn" type="submit">No</button></form>
            </div>
            <div class="hint" style="margin-top:8px">or reply YES / NO by text</div>
          </div>
        ) : <div class="card"><b>Asked {firstName(other.name)} to keep it until {fmtDay(backDay(ox.new_end))}</b><div class="hint">{money(ox.total_cents)} held on your card · charged only if {firstName(other.name)} says yes</div></div>) : null}
        {extCells.length ? (
          <form method="post" action={'/r/' + r.id + '/extend'} class="card" data-o={firstName(other.name)}>
            <b>Need it longer?</b>{extOk.length ? null : <div class="hint" style="margin-top:2px">Booked right after, so it can’t be extended</div>}
            {extOk.length ? <>
              <div class="days" style="margin-top:8px">{(() => { const dt = new Date(backDay(r.end_day) + 'T00:00:00Z'), t = r.return_time || r.pickup_time; /* first cell = the current return day + time (Scott, 11/29) */
                return <button type="button" class="on cur" disabled aria-label="Current return day"><small>{dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })}</small><b>{dt.getUTCDate()}</b><i>{t ? fmtHM(t) : '?'}</i></button>; })()}{extCells.map(d => { const ok = extOk.includes(d), p = ok ? extPrice(c.env, r, it.price_cents, it.week_cents, d) : null; const dt = new Date(backDay(d) + 'T00:00:00Z'); /* cell shows the return day (24h after the last rented day) */
                return <label style="display:block"><input type="radio" name="to" value={d} disabled={!ok} hidden data-p={p ? money(p.total) : ''} onchange="var f=this.form;[].forEach.call(f.querySelectorAll('.days button'),function(b){b.classList.remove('on')});this.nextElementSibling.classList.add('on');f.querySelector('.xgo').disabled=false;f.querySelector('.xgo').textContent='Ask ' + f.dataset.o + ' · +' + this.dataset.p" /><button type="button" class={ok ? '' : 'busy'} disabled={!ok} onclick="this.previousElementSibling.click()" style="width:100%"><small>{dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })}</small><b>{dt.getUTCDate()}</b></button></label>; })}</div>
              <button class="btn pri full xgo" type="submit" disabled style="margin-top:10px">Pick a new return day</button>
              <div class="hint" style="margin-top:6px">Card held now · charged only if {firstName(other.name)} says yes</div>
            </> : null}
          </form>
        ) : null}



        {/* a problem was reported: both sides get to the claim from here; whoever's turn it is gets a button */}
        {cl && cl.status !== 'withdrawn' ? (() => { const myTurn = turn(cl)?.who === (isOwner ? 'owner' : 'customer'); return <a class="card" href={'/r/' + r.id + '/claim'} style="border:2px solid var(--ink);display:block;text-decoration:none;color:inherit">
          <b>{cl.status === 'final' ? `Decided · ${(cl.final_cents || 0) > 0 ? `${isOwner ? firstName(other.name) + ' owes' : 'you owe'} ${money(cl.final_cents!)}` : 'no charge'}` : isOpen(cl) && cl.status === 'ruled' ? `Decision · ${(cl.award_cents || 0) > 0 ? money(cl.award_cents!) : 'no charge'} · OK it or ask for a second look` : cl.status === 'judging' || cl.status === 'reviewing' ? 'Problem reported · being decided' : 'Problem reported'}</b>
          {myTurn ? null : <div class="hint">{(cl.status === 'response' || cl.status === 'reply') ? (isOwner ? `Waiting for ${firstName(other.name)}’s side` : 'Your turn · add your side') : cl.status === 'rebuttal' ? (isOwner ? 'Your turn · reply' : `Waiting for ${firstName(other.name)}’s reply`) : cl.status === 'final' ? 'Final' : ''} <u>View</u></div>}
          {myTurn ? <span class="btn pri full" style="margin-top:10px">{isOwner ? 'Reply' : 'Add your side'}</span> : null}
        </a>; })() : null}
        {/* late return (Scott, 11/27): the owner confirms the late charge or lets it go — only the owner sees this choice */}
        {late && isOwner && !cl ? <div class="card late-card">
          <b>Came back {late.days} day{late.days > 1 ? 's' : ''} late</b>
          <div class="hint">Late returns are {money(it.price_cents)}/day from {firstName(other.name)}’s hold · only you see this choice</div>
          <div class="row" style="margin-top:10px;gap:8px">
            <form method="post" action={'/r/' + r.id + '/late'} style="flex:1"><input type="hidden" name="v" value="charge" /><button class="btn pri full" type="submit">Charge {money(late.cents)}</button></form>
            <form method="post" action={'/r/' + r.id + '/late'} style="flex:1"><input type="hidden" name="v" value="skip" /><button class="btn full" type="submit">Let it go</button></form>
          </div>
        </div> : null}
        {/* returned: the hold stays 24h so the owner can check the item */}
        {isOwner && stage === 3 && r.deposit_status === 'held' && !cl ? <div class="card" style="border:2px solid var(--ink)">
          <b>All good with the {it.name}?</b>
          <div class="row" style="margin-top:10px;gap:8px">
            <form method="post" action={'/r/' + r.id + '/allgood'} style="flex:1"><button class="btn pri full" type="submit">All good</button></form>
            <a class="btn" href={'/r/' + r.id + '/claim'} style="flex:1;padding:0 8px;display:grid;place-items:center;text-decoration:none">Report a problem</a>
          </div>
          <div class="hint" style="margin-top:8px">{money(r.deposit_cents || 0)} hold on {firstName(other.name)}’s card releases on its own {fmtT((r.returned_at || r.updated_at) + 24 * 3600e3)}</div>
        </div> : null}
        {isOwner && !cl && canOpen(r, it) === 'not_returned' ? <a class="hint" href={'/r/' + r.id + '/claim'} style="display:block;text-align:center;font-weight:700;color:#b3261e">Not back yet? Report it</a> : null}

        {/* community agreement: customer signs once confirmed; owner sees status + a copy */}
        {!dead && stage >= 1 ? (() => {
          const ow = firstName(owner.name) || 'the owner', cu = firstName(isOwner ? other.name : u.name) || 'Customer';
          const when = r.promise_at ? new Date(r.promise_at).toLocaleString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : '';
          const view = (
            <dialog id="promView" class="psheet"><div class="psheet-in">
              <div class="psheet-h"><b>{isOwner ? `${cu}’s Lendo Promise to you` : `Your Lendo Promise to ${ow}`}</b><button type="button" class="psheet-x" aria-label="Close" onclick="this.closest('dialog').close()" dangerouslySetInnerHTML={{ __html: X_SVG }} /></div>
              <div class="hint">{it.name} · {fmtRange(r.start_day, r.end_day)}</div>
              <div class="plist">{PROMISES(ow, (r.deposit_cents || 0) > 0 ? money(r.deposit_cents!) : undefined, backLine(it).replace('bring it back ', '').replace(' and ', ', ')).map(t => <div class="prom"><span class="pbox on">✓</span><span>{t}</span></div>)}</div>
              <div class="psig">{r.promise_sig ? <img src={'/p/' + r.promise_sig} alt="Signature" /> : null}<div class="hint row" style="justify-content:space-between"><span>Signed by {isOwner ? cu : 'you'}</span><span>{when}</span></div></div>
              <div class="hint" style="text-align:center;margin-top:8px">{isOwner ? 'You have a copy' : `${ow} has a copy too`}</div>
            </div></dialog>
          );
          if (r.promise_at) return view; /* "Promise signed · View" is a step in the list */
          if (r.status !== 'confirmed') return null; // only matters before pickup
          if (isOwner) return null; /* shown as the promise step */
          return (<>
            <dialog id="promSign" class="psheet"><form method="post" action={'/r/' + r.id + '/promise'} class="psheet-in" id="promForm">
              <div class="psheet-h"><b>Your Lendo Promise to {ow}</b><button type="button" class="psheet-x" aria-label="Close" onclick="this.closest('dialog').close()" dangerouslySetInnerHTML={{ __html: X_SVG }} /></div>
              <div class="hint">Neighbor to neighbor. Tap each one</div>
              <div class="plist">{PROMISES(ow, (r.deposit_cents || 0) > 0 ? money(r.deposit_cents!) : undefined, backLine(it).replace('bring it back ', '').replace(' and ', ', ')).map((t, i) => <label class="prom"><input type="checkbox" name={'p' + i} required /><span class="pbox"></span><span>{t}</span></label>)}</div>
              <div class="psig"><div class="row" style="justify-content:space-between;align-items:center"><b style="font-size:13px">Sign with your finger</b><button type="button" class="btn sm" id="sigClear" style="height:30px">Clear</button></div>
                <canvas id="sigpad" width="640" height="200" aria-label="Signature pad"></canvas>
                <div class="hint">Your finger signature is your signature</div></div>
              <input type="hidden" name="sig" id="sigData" />
              <button class="btn pri full" type="submit" id="sigGo" disabled style="margin-top:12px">Sign Lendo Promise</button>
            </form></dialog>
            {raw(`<script>(function(){var cv=document.getElementById('sigpad'),g=cv.getContext('2d'),f=document.getElementById('promForm'),go=document.getElementById('sigGo'),ink=0,down=false;
g.lineWidth=4;g.lineCap='round';g.lineJoin='round';g.strokeStyle='#1E3A2B';
function pt(e){var b=cv.getBoundingClientRect();return[(e.clientX-b.left)*cv.width/b.width,(e.clientY-b.top)*cv.height/b.height];}
function ok(){var all=[].every.call(f.querySelectorAll('input[type=checkbox]'),function(x){return x.checked;});go.disabled=!(all&&ink>12);go.textContent=!all?'Check all 3':ink>12?'Sign Lendo Promise':'Sign above with your finger';}
cv.addEventListener('pointerdown',function(e){down=true;cv.setPointerCapture(e.pointerId);var p=pt(e);g.beginPath();g.moveTo(p[0],p[1]);});
cv.addEventListener('pointermove',function(e){if(!down)return;var p=pt(e);g.lineTo(p[0],p[1]);g.stroke();ink++;});
cv.addEventListener('pointerup',function(){down=false;ok();});
document.getElementById('sigClear').onclick=function(){g.clearRect(0,0,cv.width,cv.height);ink=0;ok();};
f.addEventListener('change',ok);f.addEventListener('submit',function(){document.getElementById('sigData').value=cv.toDataURL('image/png');});ok();if(location.hash==='#promise'){history.replaceState(null,'',location.pathname+location.search);var d=document.getElementById('promSign');if(d&&!d.open)d.showModal();}})();</script>`)}
          </>);
        })() : null}

        {/* quick actions */}
        <form method="post" action={'/r/' + r.id + '/time-ok'} id="timeOkForm" hidden></form>
        {/* customer cancel: free before YES, 50% back after YES */}
        {!isOwner && (r.status === 'held' || r.status === 'confirmed') ? (
          <form method="post" action={'/r/' + r.id + '/cancel'} onsubmit={r.status === 'confirmed' ? `return confirm('Cancel? You get ${money(Math.round(r.total_cents / 2))} back — ${firstName(other.name)} already said yes')` : "return confirm('Cancel request? Nothing is charged')"} id="cancelForm" hidden>
            <button type="submit" style="width:100%;background:none;border:0;color:var(--mute);text-decoration:underline;font:inherit;font-size:13px">{r.status === 'held' ? 'Cancel request · nothing charged' : `Cancel · ${money(Math.round(r.total_cents / 2))} back (half)`}</button>
          </form>
        ) : null}
        {r.pickup_photo_key ? <div class="row"><img src={'/p/' + r.pickup_photo_key} alt="pickup" style="width:52px;height:52px;object-fit:cover;border-radius:10px;border:1.5px solid var(--ink)" /><span class="hint">pickup photo · {r.return_photo_key ? 'return photo ✓' : 'until it comes back'}</span>{r.return_photo_key ? <img src={'/p/' + r.return_photo_key} alt="return" style="width:52px;height:52px;object-fit:cover;border-radius:10px;border:1.5px solid var(--ink)" /> : null}</div> : null}

        {/* rating (Scott, 12/1, option 2): one question per screen. Customer: condition → owner 👍/👎; owner: customer 👍/👎. A 👎 opens reason chips. No separate item thumbs */}
        {(r.status === 'returned' || r.status === 'closed') && !myRating ? (() => {
          const reasons = isOwner ? ['Came back dirty', 'Came back damaged', 'Late / no-show', 'Other'] : ["Item didn't work", 'Not as pictured', 'Late / no-show', 'Other'];
          const nm = firstName(other.name);
          const ph = it.avatar_key ? '/p/' + it.avatar_key : photos[0] ? '/c/' + photos[0].r2_key + '?s=300' : '';
          const n = isOwner ? 1 : 2;
          const bars = (k: number) => <div class="rt-bars">{Array.from({ length: n }, (_, i) => <i class={i < k ? 'on' : ''}></i>)}</div>;
          return <form method="post" action={'/r/' + r.id + '/rate'} class="rt" id="rtForm">
            <input type="hidden" name="grade" id="rtGrade" /><input type="hidden" name="stars" id="rtStars" /><input type="hidden" name="reason" id="rtReason" />
            {!isOwner ? <div class="rt-step" data-s="1">
              {bars(1)}
              {ph ? <img class="rt-ph cut" data-trim="1" src={ph} alt="" /> : null}
              <b class="rt-nm">{shortOf(it)}</b>
              <span class="rt-sub">Condition</span>
              <div class="rt-grades">{GRADES.map(g => <button type="button" class="rt-g" data-g={g} aria-label={'Condition ' + g}><Grade g={g} /></button>)}</div>
            </div> : null}
            <div class="rt-step" data-s="2" hidden={!isOwner}>
              {bars(n)}
              <Avatar name={other.name} photo={other.photo_key} size={110} cls="rt-av" />
              <b class="rt-nm">{nm}</b>
              <div class="rt-thumbs"><button type="button" data-n="5" aria-label="Thumbs up">👍</button><button type="button" data-n="1" aria-label="Thumbs down">👎</button></div>
              <div class="rt-why" hidden>{reasons.map(x => <button type="button" data-r={x}>{x}</button>)}</div>
            </div>
            {raw(`<script>(function(){var f=document.getElementById('rtForm');if(!f)return;var st=f.querySelectorAll('.rt-step');
function show(k){st.forEach(function(s){s.hidden=s.dataset.s!==k})}
f.querySelectorAll('.rt-g').forEach(function(b){b.onclick=function(){f.querySelectorAll('.rt-g').forEach(function(x){x.classList.toggle('on',x===b)});document.getElementById('rtGrade').value=b.dataset.g;setTimeout(function(){show('2')},250)}});
f.querySelectorAll('.rt-thumbs button').forEach(function(b){b.onclick=function(){f.querySelectorAll('.rt-thumbs button').forEach(function(x){x.classList.toggle('on',x===b)});document.getElementById('rtStars').value=b.dataset.n;var w=f.querySelector('.rt-why');if(b.dataset.n==='5'){w.hidden=true;setTimeout(function(){f.submit()},250)}else{w.hidden=false}}});
f.querySelectorAll('.rt-why button').forEach(function(b){b.onclick=function(){b.classList.add('on');document.getElementById('rtReason').value=b.dataset.r;setTimeout(function(){f.submit()},250)}});})();</script>`)}
          </form>;
        })() : myRating ? <div class="hint">You gave {myRating >= 3 ? '👍' : '👎'}</div> : null}
        {isOwner && (r.status === 'returned' || r.status === 'closed') && !cl && r.deposit_status !== 'held' ? <div class="flagrow" style="justify-content:flex-start"><Flag kind="rental" target={r.id} rental={r.id} back={'/r/' + r.id} user={u} label="Problem with the return?" /></div> : null}

      </div>
        <div class="msgs">
          {msgs.results.map(m => {
            const me = m.sender_id === u.id, sys = !m.sender_id;
            return <div class={'msg' + (me ? ' me' : sys ? ' sys' : '')}><div class="bub"><Linked t={sys ? sysT(m.body) : m.body} />{!me && !sys && FLAGGABLE.test(m.body) ? <Flag kind="message" target={String(m.id)} rental={r.id} back={'/r/' + r.id} user={u} cls="msgflag" /> : null /* flag only shows on flaggable text */}</div><div class="meta">{sys ? '' : (me ? 'You' : firstName(m.sender_name)) + (m.via === 'text' ? ' · by text' : '') + ' · '}{fmtT(m.created_at)}</div></div>;
          })}
        </div>
      </div>
      {!dead ? (
        <div class="rdock">
          {(r.deposit_cents || 0) > 0 && (stage === 1 || stage === 2) && r.deposit_status !== 'released' ? (() => {
            const amt = money(r.deposit_cents!), nm = firstName(other.name), st = r.deposit_status;
            if (st === 'held') return null;
            if (st === 'failed') return isOwner
              ? <form class="rhold bad" method="post" action={'/r/' + r.id + '/hold'}>✕ {nm}'s card didn't take the {amt} hold — hold off on handing it over <button type="submit">Try again</button></form>
              : <div class="rhold bad">Your card didn't take the {amt} hold · <a href={'/r/' + r.id + '/card'}>Add a card</a></div>;
            return null;
          })() : null}
          {stage === 1 || stage === 2 ? <div class="rchips">
            {isOwner && stage === 1 && localToday(it.lng) < r.start_day ? <span class="hint" style="align-self:center">Hand it over {fmtDay(r.start_day)} · the button shows up that day</span> : isOwner ? <>
              <form method="post" action={'/r/' + r.id + (stage === 1 ? '/pickup' : '/return')} enctype="multipart/form-data"><label class="rchip hot">📷 {stage === 1 ? 'Handed over' : 'Got it back'}<input type="file" name="photo" accept="image/*" capture="environment" hidden onchange="this.form.submit()" /></label></form>
              {stage === 1 && (r.deposit_cents || 0) > HIGH_CENTS ? null : <form method="post" action={'/r/' + r.id + (stage === 1 ? '/pickup' : '/return')} enctype="multipart/form-data" onsubmit={`return confirm('${stage === 1 ? 'Mark picked up' : 'Mark returned'} without a photo?')`}><button class="rchip" type="submit">✓ No photo</button></form>}
            </> : null}
            {meetDue(stage === 1 ? r.start_day : backDay(r.end_day), stage === 1 ? r.pickup_time : r.return_time || r.pickup_time, it.lng) ? <><a class="rchip qr sms-only" href={smsHref(c.env, "I'm here")} style="text-decoration:none">I’m here</a><form method="post" action={'/r/' + r.id + '/msg'} class="web-only"><input type="hidden" name="body" value="I'm here" /><button class="rchip qr" type="submit">I’m here</button></form></> : null}

          </div> : null}
          <form method="post" action={'/r/' + r.id + '/msg'} class="compose" style="position:static;padding:6px 0 0">
            <input name="body" placeholder={`Message ${firstName(other.name)}`} required maxlength={500} autocomplete="off" />
            <button type="submit" aria-label="Send" dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
          </form>
        </div>
      ) : null}
      <script src="/live.js" data-ver={'/api/chatver?r=' + r.id} data-swap=".rcard,.msgs,.chatbar,.hchat" defer></script>
    </Layout>
  );
});

rentals.post('/r/:id/accept', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  const f = await c.req.parseBody();
  const disc = String(f.rent || '').trim();
  const cents = disc === '' ? undefined : Math.round(parseFloat(disc) * 100);
  await accept(c.env, r, cents != null && !isNaN(cents) ? Math.max(0, Math.min(cents, r.rent_cents)) : undefined);
  return c.redirect('/r/' + r.id);
});
rentals.post('/r/:id/cancel', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.renter_id !== u.id) return c.notFound();
  await customerCancel(c.env, r);
  return c.redirect('/r/' + r.id);
});
rentals.post('/r/:id/decline', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  await decline(c.env, r, 'declined');
  return c.redirect('/r/' + r.id);
});
/* a customer's message before renting: first one texts the owner the question, later ones relay */
async function sendMsg(c: Ctx, u: User, r: Rental, body: string) {
  if (body && r.status === 'inquiry') {
    await c.env.DB.prepare('UPDATE rentals SET updated_at = ? WHERE id = ?').bind(now(), r.id).run();
    const first = !(await c.env.DB.prepare('SELECT 1 FROM messages WHERE rental_id = ? LIMIT 1').bind(r.id).first());
    if (first && u.id === r.renter_id) {
      const it = (await listingById(c.env.DB, r.listing_id))!; const owner = (await userById(c.env.DB, r.owner_id))!;
      await addMessage(c.env, r.id, u.id, body, 'web');
      c.executionCtx.waitUntil(textUser(c.env, owner, `${firstName(u.name)} asked about your ${shortOf(it)}: "${body}" · reply here to answer ${c.env.APP_URL}/r/${r.id}`, 'rental', r.id).catch(e => logErr(c.env.DB, 'ask text', e, { rental: r.id })));
      return;
    }
  }
  if (body) await relay(c.env, r, u, body, 'web', p => c.executionCtx.waitUntil(p)); /* saved now, texted in the background */
}
rentals.post('/r/:id/msg', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.notFound();
  const b = await c.req.parseBody();
  await sendMsg(c, u, r, String(b.body || '').trim().slice(0, 500));
  if (c.req.header('x-lendo-js')) return c.body(null, 204); /* live.js sent it in place: no page reload */
  const bk = String(b.back || '');
  return c.redirect(/^\/inbox\?with=[\w-]+$/.test(bk) ? bk + '#end' : '/r/' + r.id + '#end');
});
rentals.post('/r/:id/extend', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.renter_id !== u.id) return c.notFound();
  const to = String((await c.req.parseBody()).to || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) return c.redirect('/r/' + r.id);
  const res = await askExtension(c.env, r, to);
  if ('error' in res) return c.text(res.error, 409);
  return c.redirect(res.url, 303);
});
rentals.post('/r/:id/ext/:xid/:v', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  const x = await extById(c.env, c.req.param('xid'));
  if (!x || x.rental_id !== r.id || x.status !== 'held') return c.redirect('/r/' + r.id);
  if (c.req.param('v') === 'accept') await acceptExt(c.env, x); else if (c.req.param('v') === 'decline') await declineExt(c.env, x, 'declined');
  return c.redirect('/r/' + r.id);
});
/* owner confirms a late charge (→ a 'late' claim, decided like any other) or lets it go (private, logged) */
rentals.post('/r/:id/late', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  const it = (await listingById(c.env.DB, r.listing_id))!;
  const late = canOpen(r, it) === 'returned' ? lateInfo(r, it) : null;
  if (!late || await claimFor(c.env, r.id) || await lateWaived(c.env, r.id)) return c.redirect('/r/' + r.id);
  if ((await c.req.parseBody()).v === 'charge') {
    await openClaim(c.env, r, 'late', `Returned ${late.days} day${late.days > 1 ? 's' : ''} late (due ${fmtDay(backDay(r.end_day))}${r.return_time || r.pickup_time ? ' ' + fmtHM(r.return_time || r.pickup_time!) : ''}) · ${money(it.price_cents)}/day = ${money(late.cents)}`, []);
    await logEvent(c.env.DB, 'rental.late_charge', { user: u.id, rental: r.id, cents: late.cents, data: { days: late.days } });
    return c.redirect('/r/' + r.id + '/claim');
  }
  await logEvent(c.env.DB, 'rental.late_waived', { user: u.id, rental: r.id, cents: late.cents, data: { days: late.days } });
  return c.redirect('/r/' + r.id);
});
rentals.post('/r/:id/time', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.notFound();
  const f = await c.req.parseBody(), t = String(f.t || ''), kind = f.kind === 'return' ? 'return' : 'pickup';
  if (!TIMES.includes(t)) return c.redirect('/r/' + r.id);
  const col = kind === 'return' ? 'return_time' : 'pickup_time';
  await c.env.DB.prepare(`UPDATE rentals SET ${col} = ?, updated_at = ? WHERE id = ?`).bind(t, now(), r.id).run();
  await logEvent(c.env.DB, 'rental.' + col, { user: u.id, rental: r.id, data: { t, was: (r as any)[col] ?? null } });
  const it = (await listingById(c.env.DB, r.listing_id))!;
  await relay(c.env, r, u, `${kind === 'return' ? 'Return' : 'Pickup'} ${dayWord(kind === 'return' ? backDay(r.end_day) : r.start_day, it.lng)} around ${fmtHM(t)}?`, 'web');
  return c.redirect('/r/' + r.id);
});
/* customer confirms the pickup time on the page (same as texting OK) */
rentals.post('/r/:id/time-ok', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.renter_id !== u.id) return c.notFound();
  await confirmTime(c.env, r, 'web');
  return c.redirect('/r/' + r.id);
});
rentals.get('/r/:id/cal.ics', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id) || !r.pickup_time) return c.notFound();
  const it = await listingById(c.env.DB, r.listing_id), owner = await userById(c.env.DB, r.owner_id);
  return c.body(rentalIcs(r, it?.name || 'Lendo rental', owner ? spotOf(r, owner) : '', `${c.env.APP_URL}/r/${r.id}`), 200, { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="lendo.ics"' });
});
rentals.post('/r/:id/spot', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.notFound();
  const spot = String((await c.req.parseBody()).spot || '').trim().slice(0, 80);
  if (spot) { await c.env.DB.prepare('UPDATE rentals SET meet_spot = ?, updated_at = ? WHERE id = ?').bind(spot, now(), r.id).run(); await relay(c.env, r, u, `Let's meet at ${spot}`, 'web');
    if (r.time_ok_at && r.status === 'confirmed') await sendInvites(c.env, { ...r, meet_spot: spot }); /* new place: calendar events updated */ }
  return c.redirect('/r/' + r.id);
});
async function savePhoto(c: any, r: Rental, kind: 'pickup' | 'return'): Promise<string | null> {
  const f = await c.req.parseBody();
  const p = f.photo;
  if (!(p instanceof File) || !p.size) return null;
  const key = `rentals/${r.id}/${kind}-${id()}.jpg`;
  await c.env.PHOTOS.put(key, await p.arrayBuffer(), { httpMetadata: { contentType: p.type || 'image/jpeg' } });
  return key;
}
rentals.post('/r/:id/promise', requireUser, async (c) => {
  const u = c.get('user')!;
  const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.renter_id !== u.id) return c.notFound();
  if (r.promise_at) return c.redirect('/r/' + r.id);
  const f = await c.req.parseBody();
  if (!['p0', 'p1', 'p2'].every(k => f[k])) return c.redirect('/r/' + r.id);
  const m = String(f.sig || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  let key: string | null = null;
  if (m && m[1].length < 400_000) {
    const bin = Uint8Array.from(atob(m[1]), ch => ch.charCodeAt(0));
    key = `rentals/${r.id}/promise.png`;
    await c.env.PHOTOS.put(key, bin, { httpMetadata: { contentType: 'image/png' } });
  }
  await c.env.DB.prepare('UPDATE rentals SET promise_at = ?, promise_sig = ? WHERE id = ? AND promise_at IS NULL').bind(Date.now(), key, r.id).run();
  await logEvent(c.env.DB, 'promise.signed', { user: u.id, rental: r.id });
  /* no text to the owner: the Promise is the customer's step, nothing for the owner to track (Scott, 11/30) */
  return c.redirect('/r/' + r.id);
});

/* owner checked the returned item: release the hold now */
rentals.post('/r/:id/allgood', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  await allGood(c.env, r, 'owner');
  return c.redirect('/r/' + r.id);
});
/* deposit hold: owner retries a hold that didn't take; customer adds a card for it */
rentals.post('/r/:id/hold', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  if ((r.status === 'confirmed' || r.status === 'picked_up') && r.deposit_status === 'failed') await holdDeposit(c.env, r);
  return c.redirect('/r/' + r.id);
});
rentals.get('/r/:id/card', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.renter_id !== u.id) return c.notFound();
  if (r.deposit_status !== 'failed' && r.deposit_status !== 'due') return c.redirect('/r/' + r.id);
  const url = await cardSetupUrl(c.env, r);
  return c.redirect(url || '/r/' + r.id);
});
rentals.post('/r/:id/pickup', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  const photo = await savePhoto(c, r, 'pickup');
  /* a hold over $500 needs the handover photo: it's the proof of what was handed over, and in what shape */
  if (!photo && (r.deposit_cents || 0) > HIGH_CENTS && r.status === 'confirmed') return c.redirect('/r/' + r.id + '?needphoto=1');
  const ok = await pickedUp(c.env, r, photo);
  return c.redirect('/r/' + r.id + (ok ? '?hi=1' : ''));
});
rentals.post('/r/:id/return', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || r.owner_id !== u.id) return c.notFound();
  await returned(c.env, r, await savePhoto(c, r, 'return'));
  return c.redirect('/r/' + r.id);
});
rentals.post('/r/:id/rate', requireUser, async (c) => {
  const u = c.get('user')!; const r = await rentalById(c.env.DB, c.req.param('id'));
  if (!r || (r.owner_id !== u.id && r.renter_id !== u.id) || !['returned', 'closed'].includes(r.status)) return c.notFound();
  const f = await c.req.parseBody();
  const stars = Math.min(5, Math.max(1, parseInt(String(f.stars || '0'), 10) || 0));
  /* no separate item thumbs (Scott, 12/1): the customer's item rating comes from their 👍 or an item reason on their 👎 */
  const REASONS = ["Item didn't work", 'Not as pictured', 'Late / no-show', 'Other', 'Came back dirty', 'Came back damaged'];
  const reason = REASONS.includes(String(f.reason || '')) ? String(f.reason) : '';
  const itemStars = stars >= 3 ? 5 : reason === "Item didn't work" || reason === 'Not as pictured' ? 1 : 0;
  if (reason) await logEvent(c.env.DB, 'rate.reason', { user: u.id, rental: r.id, data: { reason } });
  if (u.id === r.renter_id && itemStars) await c.env.DB.prepare('UPDATE rentals SET item_rating = ? WHERE id = ?').bind(itemStars, r.id).run().catch(() => {});
  if (stars) await rate(c.env, r, u, stars, String(f.review || '').trim().slice(0, 200));
  if (u.id === r.renter_id && isGrade(f.grade)) await c.env.DB.prepare('UPDATE rentals SET grade = ? WHERE id = ?').bind(f.grade, r.id).run().catch(() => {});
  return c.redirect('/r/' + r.id);
});

// ---------- Message the owner before renting: an 'inquiry' thread (same chat as rentals, same text relay) ----------
async function inquiryFor(c: Ctx, u: User, it: Listing) {
  const ex = await c.env.DB.prepare(`SELECT * FROM rentals WHERE listing_id = ? AND renter_id = ? AND status = 'inquiry' ORDER BY updated_at DESC LIMIT 1`).bind(it.id, u.id).first<Rental>();
  if (ex) return ex;
  const rid = id('r'), t = now(), d = dayStr(new Date());
  await c.env.DB.prepare(`INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, credit_cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,0,0,0,0,0,'inquiry',?,?)`)
    .bind(rid, it.id, it.owner_id, u.id, d, d, t, t).run();
  return (await rentalById(c.env.DB, rid))!;
}
rentals.get('/i/:id/ask', requireUser, async (c) => {
  const u = c.get('user')!;
  const it = await listingById(c.env.DB, c.req.param('id'));
  if (!it || it.status !== 'live' || it.demo) return c.notFound();
  if (it.owner_id === u.id) return c.redirect('/i/' + it.id);
  return c.redirect('/r/' + (await inquiryFor(c, u, it)).id);
});
/* inline ask on the item page */
rentals.post('/i/:id/ask', requireUser, async (c) => {
  const u = c.get('user')!;
  const it = await listingById(c.env.DB, c.req.param('id'));
  if (!it || it.status !== 'live' || it.demo || it.owner_id === u.id) return c.notFound();
  const body = String((await c.req.parseBody()).body || '').trim().slice(0, 500);
  const r = await inquiryFor(c, u, it);
  if (body) { await sendMsg(c, u, r, body); await logEvent(c.env.DB, 'rental.question', { user: u.id, rental: r.id, listing: it.id }); }
  return (c.req.header('accept') || '').includes('application/json') ? c.json({ ok: true, rid: r.id }) : c.redirect('/r/' + r.id);
});

// ---------- Your rentals + Inbox ----------
rentals.get('/rentals', requireUser, async (c) => {
  const u = c.get('user')!;
  const rows = await c.env.DB.prepare(`SELECT r.*, l.name item, o.name owner_name, n.name renter_name, (SELECT COUNT(*) FROM messages m WHERE m.rental_id = r.id AND m.sender_id IS NOT NULL AND m.sender_id != ?3 AND m.created_at > COALESCE((SELECT seen_at FROM thread_reads t WHERE t.user_id = ?3 AND t.rental_id = r.id), 0)) unread, (SELECT COALESCE(SUM(COALESCE(x.payout_cents, x.rent_cents)),0) FROM rental_extensions x WHERE x.rental_id = r.id AND x.status = 'confirmed') x_rent, (SELECT COALESCE(SUM(x.total_cents),0) FROM rental_extensions x WHERE x.rental_id = r.id AND x.status = 'confirmed') x_total FROM rentals r JOIN listings l ON l.id = r.listing_id JOIN users o ON o.id = r.owner_id JOIN users n ON n.id = r.renter_id WHERE (r.owner_id = ?1 OR r.renter_id = ?2) AND r.status != 'requested' AND NOT (r.status = 'inquiry' AND EXISTS (SELECT 1 FROM rentals x WHERE x.listing_id = r.listing_id AND x.renter_id = r.renter_id AND x.status NOT IN ('inquiry','requested') AND x.created_at > r.created_at)) ORDER BY r.updated_at DESC LIMIT 100`).bind(u.id, u.id, u.id).all<Rental & { item: string; owner_name: string | null; renter_name: string | null; unread: number; x_rent: number; x_total: number }>().catch(() => ({ results: [] as any[] }));
  const ph = await firstPhotos(c.env.DB, [...new Set(rows.results.map(r => r.listing_id))]);
  const showPay = !!u.stripe_account_id || (await payoutWaiting(c.env, u.id)) > 0; /* only when money is waiting (Scott, 11/30) */
  const label = (r: Rental) => ({ held: 'waiting for YES', confirmed: 'confirmed · set pickup', picked_up: 'out', returned: 'returned · rate', closed: 'done', declined: 'declined', expired: 'expired', canceled: 'canceled', requested: '', inquiry: 'question' }[r.status]);
  return c.html(
    <Layout title="Your rentals" user={u}>
      {showPay ? <div style="padding:10px 16px 0;display:flex;justify-content:flex-end"><a class="btn sm" href="/payout" style="width:auto">💸 Get paid</a></div> : null}
      <div style="height:12px"></div>
      <div class="rlist">
      {rows.results.length ? rows.results.map(r => (
        <a class="inboxrow" href={'/r/' + r.id}>
          {ph[r.listing_id] ? <img class="cut" data-trim="1" src={'/c/' + ph[r.listing_id] + '?s=200'} alt="" /> : <div class="ph"></div>}
          <div style="min-width:0;flex:1">
            <div style="font-weight:800">{r.item}</div>
            <div style="font-size:13px">{r.status === 'inquiry' ? (r.owner_id === u.id ? `${firstName(r.renter_name)} asked` : `asked ${firstName(r.owner_name)}`) : <>{fmtRange(r.start_day, r.end_day)} · {r.owner_id === u.id ? `to ${firstName(r.renter_name)} · +${money(payoutOf(r) + (r.x_rent || 0))}` : `from ${firstName(r.owner_name)} · ${money(r.total_cents + (r.x_total || 0))}`}</>}</div>
            <div class="hint">{label(r)}</div>
          </div>
          {r.status === 'held' && r.owner_id === u.id ? <span class="pill" style="background:var(--orange);color:#fff">YES?</span> : r.unread ? <span class="badge-n">{r.unread}</span> : null}
        </a>
      )) : <div class="hint" style="padding:24px 16px">No rentals yet. <a href="/">Browse the map</a>.</div>}
      </div>
      <script src="/live.js" data-ver="/api/chatver" data-swap=".rlist,.hchat" defer></script>
    </Layout>
  );
});

// Saved-search alerts: every search is saved automatically; this is where they turn them off
rentals.get('/alerts', requireUser, async (c) => {
  const u = c.get('user')!;
  const rows = (await c.env.DB.prepare('SELECT id, query, hood, active, created_at FROM saved_searches WHERE user_id = ? ORDER BY active DESC, created_at DESC LIMIT 100').bind(u.id).all<{ id: string; query: string; hood: string | null; active: number; created_at: number }>()).results;
  return c.html(
    <Layout title="Search alerts" user={u}>
      <div style="padding:14px 16px 4px"><div style="font-size:22px;font-weight:900">Search alerts</div>
        <div class="hint">Every search is saved. When a match is listed nearby you get a text — 1 a day, reply YES for more. Held matches come in one morning text</div></div>
      {rows.length ? rows.map(r => (
        <form method="post" action={`/alerts/${r.id}/toggle`} class="inboxrow" style={r.active ? '' : 'opacity:.5'}>
          <div style="min-width:0;flex:1"><div style="font-weight:800">{r.query}</div><div class="hint">{r.hood ? `near ${r.hood}` : 'near where you searched'}{r.active ? '' : ' · off'}</div></div>
          <button class="btn" style="width:auto;height:36px;padding:0 14px;font-size:14px">{r.active ? 'Turn off' : 'Turn on'}</button>
        </form>
      )) : <div class="hint" style="padding:24px 16px">No alerts yet. Search the <a href="/">map</a> for something you'd rent</div>}
    </Layout>
  );
});
rentals.post('/alerts/:id/toggle', requireUser, async (c) => {
  const u = c.get('user')!;
  await c.env.DB.prepare('UPDATE saved_searches SET active = 1 - active WHERE id = ? AND user_id = ?').bind(c.req.param('id'), u.id).run();
  await logEvent(c.env.DB, 'alert.toggled', { user: u.id, data: { id: c.req.param('id') } });
  const back = String((await c.req.parseBody().catch(() => ({} as any))).back || '');
  return c.redirect(back === '/saved' ? '/saved' : '/alerts');
});

// URLs in a message → tappable links (text stays escaped by JSX)
const Linked = ({ t }: { t: string }) => <>{t.split(/(https?:\/\/[^\s)]+)/g).map((part, i) => i % 2 ? <a href={part.replace(/[.,!?]+$/, '')} class="msglink">{part.replace(/^https?:\/\//, '').replace(/[.,!?]+$/, '')}</a> : part)}</>;

// Inbox = the chat with Lendo: what we text you + what you send back, oldest at top, newest at the bottom, box at the bottom.
/* live chat: pages poll this every 10s (only while visible) and refresh the chat + status card when it changes */
rentals.get('/api/chatver', requireUser, async (c) => {
  const u = c.get('user')!, rid = c.req.query('r') || '', wid = c.req.query('with') || '';
  let v = '';
  if (rid) {
    const r = await rentalById(c.env.DB, rid);
    if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.json({ v: '' }, 404);
    const m = await c.env.DB.prepare(`SELECT COUNT(*) n, MAX(created_at) t FROM messages WHERE rental_id IN (SELECT id FROM rentals WHERE id = ?1 OR (listing_id = ?2 AND renter_id = ?3 AND status = 'inquiry'))`).bind(r.id, r.listing_id, r.renter_id).first<{ n: number; t: number }>();
    const x = await c.env.DB.prepare(`SELECT COUNT(*) || ':' || GROUP_CONCAT(status) s FROM rental_extensions WHERE rental_id = ?`).bind(r.id).first<{ s: string }>().catch(() => null);
    v = [m?.n, m?.t, r.status, r.updated_at, r.deposit_status, r.promise_at, r.meet_spot, r.pickup_time, r.return_time, r.owner_rating, r.renter_rating, x?.s].join('|');
  } else {
    const a = await c.env.DB.prepare(`SELECT (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at),0) FROM outbound_texts WHERE user_id = ?1) o, (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at),0) FROM inbound_texts WHERE user_id = ?1) i, (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at),0) FROM rentals WHERE owner_id = ?1 OR renter_id = ?1) r, (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at),0) FROM messages WHERE rental_id IN (SELECT id FROM rentals WHERE (owner_id = ?1 AND (?2 = '' OR renter_id = ?2)) OR (renter_id = ?1 AND (?2 = '' OR owner_id = ?2)))) m`).bind(u.id, wid).first<{ o: string; i: string; r: string; m: string }>().catch(() => null);
    v = [a?.o, a?.i, a?.r, a?.m].join('|');
  }
  return c.json({ v }, 200, { 'cache-control': 'no-store' });
});
/* the inbox pins each open rental on top: one tap back to its timeline (Heif 12/10: lost the rental in the general inbox) */
type PinRow = { id: string; status: Rental['status']; owner_id: string; start_day: string; end_day: string; pickup_time: string | null; return_time: string | null; owner_rating: number | null; renter_rating: number | null; name: string; short_name: string | null; avatar_key: string | null; listing_id: string };
const openRentals = async (db: D1Database, uid: string, wid: string) => {
  const rows = (await db.prepare(`SELECT r.id, r.status, r.owner_id, r.start_day, r.end_day, r.pickup_time, r.return_time, r.owner_rating, r.renter_rating, r.listing_id, l.name, l.short_name, l.avatar_key FROM rentals r JOIN listings l ON l.id = r.listing_id WHERE (r.owner_id = ?1 OR r.renter_id = ?1) AND (?2 = '' OR r.owner_id = ?2 OR r.renter_id = ?2) AND r.status IN ('held','confirmed','picked_up','returned') ORDER BY r.start_day, r.created_at LIMIT 12`).bind(uid, wid).all<PinRow>().catch(() => ({ results: [] as PinRow[] }))).results
    .filter(r => r.status !== 'returned' || (r.owner_id === uid ? r.owner_rating : r.renter_rating) == null).slice(0, 4);
  const ph = await firstPhotos(db, rows.filter(r => !r.avatar_key).map(r => r.listing_id));
  return rows.map(r => ({ ...r, img: r.avatar_key ? '/p/' + r.avatar_key : ph[r.listing_id] ? '/c/' + ph[r.listing_id] + '?s=120' : '' }));
};
function Pins(p: { rows: (PinRow & { img: string })[]; me: string }) {
  const t = (x: string | null) => x ? ' ' + hm12(x) : '';
  const say = (r: PinRow) => r.status === 'held' ? (r.owner_id === p.me ? 'YES or NO?' : 'Waiting for YES')
    : r.status === 'confirmed' ? 'Pickup ' + fmtDay(r.start_day) + t(r.pickup_time)
    : r.status === 'picked_up' ? 'Back ' + fmtDay(backDay(r.end_day)) + t(r.return_time || r.pickup_time)
    : 'Rate it';
  return <div class="opins">{p.rows.map(r => <a class="opin" href={'/r/' + r.id}>
    {r.img ? <img class="cut" data-trim="1" src={r.img} alt="" /> : <span class="ph"></span>}
    <span class="opin-t"><b>{shortOf(r)}</b><span>{say(r)}</span></span>
    <span class="opin-go" dangerouslySetInnerHTML={{ __html: CHEV_SVG }} />
  </a>)}</div>;
}
rentals.get('/inbox', requireUser, async (c) => {
  const u = c.get('user')!;
  const out = (await c.env.DB.prepare(`SELECT body, category, rental_id, created_at FROM outbound_texts WHERE user_id = ? AND category != 'login' ORDER BY created_at DESC LIMIT 100`).bind(u.id).all<{ body: string; category: string; rental_id: string | null; created_at: number }>()).results;
  const inn = (await c.env.DB.prepare(`SELECT body, via, created_at FROM inbound_texts WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`).bind(u.id).all<{ body: string; via: string; created_at: number }>().catch(() => ({ results: [] as { body: string; via: string; created_at: number }[] }))).results;
  const all = [...out.map(t => ({ me: false, body: t.body, rid: t.rental_id, at: t.created_at, via: '' })), ...inn.map(t => ({ me: true, body: t.body, rid: null as string | null, at: t.created_at, via: t.via }))]
    .sort((a, b) => a.at - b.at).slice(-150);
  const chats = await chatList(c.env.DB, u.id);
  /* ?with=<user>: every message between the two of them, across rentals; sending goes to the latest rental */
  const wid = c.req.query('with') || '';
  const wrows = wid ? chats.filter(r => r.owner_id === wid || r.renter_id === wid) : [];
  if (wid && !wrows.length) return c.redirect('/inbox');
  const wname = wrows.length ? firstName(wrows[0].owner_id === wid ? wrows[0].owner_name : wrows[0].renter_name) : '';
  const wmsgs = wrows.length ? (await c.env.DB.prepare(`SELECT sender_id, body, rental_id, created_at FROM messages WHERE rental_id IN (${wrows.map(() => '?').join(',')}) ORDER BY created_at`).bind(...wrows.map(r => r.id)).all<{ sender_id: string | null; body: string; rental_id: string; created_at: number }>()).results : [];
  const itemOf = (rid: string) => wrows.find(r => r.id === rid)?.item || '';
  const paused = await textsPaused(c.env, u);
  const fmtT = (t: number) => new Date(t).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const pins = await openRentals(c.env.DB, u.id, wid);
  return c.html(
    <Layout title="Chats" user={u} headerCenter={<span class="sp"></span>}>
      <ChatPick rows={chats} me={u.id} cur={wid ? '/inbox?with=' + wid : '/inbox'} />
      <Pins rows={pins} me={u.id} />
      {paused ? <a class="hint sms-only" href={smsHref(c.env, 'OK')} style="text-align:center;color:#b3261e;font-weight:700;margin:10px 12px 0;display:block">📵 Your texts from Lendo are paused · <u>tap to text OK</u></a> : null}
      <div class="msgs" id="inbox" style="padding:12px 12px 8px">
        {wid ? wmsgs.map(m => { const me = m.sender_id === u.id, sys = !m.sender_id; return (
          <div class={'msg' + (me ? ' me' : sys ? ' sys' : '')}>
            <div class="bub"><Linked t={sys ? sysT(m.body) : m.body} /></div>
            <div class="meta">{sys ? '' : (me ? 'You' : wname) + ' · '}{fmtT(m.created_at)} · <a href={'/r/' + m.rental_id}>{itemOf(m.rental_id)}</a></div>
          </div>); }) : all.length ? all.map(m => (
          <div class={'msg' + (m.me ? ' me' : '')}>
            <div class="bub"><Linked t={m.me ? m.body : m.body.replace(/\s*\(Reply OK to get links \+ updates here\.?\)\s*$/, '')} /></div>
            <div class="meta">{m.me ? 'You' + (m.via === 'text' ? ' · by text' : '') : 'Lendo'} · {fmtT(m.at)}{m.rid ? <> · <a href={'/r/' + m.rid}>open</a></> : null}</div>
          </div>
        )) : <div class="hint" style="padding:16px 4px">Nothing here yet</div>}
        <div id="end" />
      </div>
      <form method="post" action={wid ? '/r/' + wrows[0].id + '/msg' : '/inbox'} class="compose" id="compose">
        {wid ? <input type="hidden" name="back" value={'/inbox?with=' + wid} /> : null}
        <input name="body" placeholder={wid ? `Message ${wname}` : 'Message Lendo (same as texting us)'} required maxlength={500} autocomplete="off" />
        <button type="submit" aria-label="Send" dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
      </form>
      <script dangerouslySetInnerHTML={{ __html: `window.scrollTo(0, document.body.scrollHeight)` }} />
      <script src="/live.js" data-ver={'/api/chatver' + (wid ? '?with=' + wid : '')} data-swap=".opins,.msgs,.chatbar,.hchat" defer></script>
    </Layout>
  );
});
rentals.post('/inbox', requireUser, async (c) => {
  const u = c.get('user')!;
  const body = String((await c.req.parseBody()).body || '').trim().slice(0, 500);
  if (body) await handleText(c, u, body, 'web');
  if (c.req.header('x-lendo-js')) return c.body(null, 204);
  return c.redirect('/inbox#end');
});

// ---------- Owner balance + cash-out (Stripe Connect Express) ----------
// Rent sits in the owner's Lendo balance; they cash out here: 1 free per quarter, $200+ always free, else $2 (cashQuote / cashOut in stripe.ts)
rentals.get('/payout', requireUser, async (c) => {
  const u = c.get('user')!;
  const s = stripe(c.env);
  let connected = false, detail = '';
  if (s && u.stripe_account_id) {
    try { connected = await payoutsReady(c.env, u.stripe_account_id); detail = connected ? '' : 'Setup not finished yet'; } catch { detail = 'Could not reach Stripe'; }
    if (connected) await flushPendingPayouts(c.env, u).catch(() => 0); /* claim payouts owed from before they connected */
  }
  const q = await cashQuote(c.env, u);
  const canSetup = !!u.stripe_account_id || q.ready + q.later > 0 || !!c.req.query('w'); /* only when money is waiting; ?w=1 = a texted link that says money is waiting (e.g. the $10 promo cash) */
  const sent = Number(c.req.query('sent') || 0), fee = Number(c.req.query('fee') || 0);
  const feeLine = q.ready >= CASH_FREE_CENTS ? `Free · cash-outs of ${money(CASH_FREE_CENTS)} or more are always free`
    : q.freeLeft ? `Free · 1 free cash-out every 3 months, ${money(CASH_FREE_CENTS)}+ always free`
    : `${money(CASH_FEE_CENTS)} fee · free again next quarter, or wait until you have ${money(CASH_FREE_CENTS)}`;
  return c.html(
    <Layout title="Get paid" user={u}>
      <section class="sec" style="border-bottom:0">
        {sent ? <div class="flash" style="margin:0 0 12px">✓ {money(sent)} on its way to your bank{fee ? ` · ${money(fee)} fee` : ''} · usually about 2 business days</div> : null}
        {!s ? <div class="flash err" style="margin:0 0 12px">Stripe isn't configured on this server yet.</div>
          : !canSetup ? <><h2 class="pay-h">Your Lendo balance</h2><p class="hint" style="font-size:15px">Nothing to pay out yet · when someone rents your stuff, Lendo texts you a link to add a debit card or bank</p></>
          : connected ? <>
            <h2 class="pay-h">Your Lendo balance</h2>
            <div class="pay-amt">{money(q.ready)}</div>
            {q.ready > q.fee ? <form method="post" action="/payout/cash"><button class="btn pri full" type="submit">Cash out {money(q.ready - q.fee)}</button><p class="hint">{feeLine}</p></form>
              : q.ready > 0 ? <p class="hint">{feeLine}</p> : sent ? null : <p class="hint">Nothing ready to cash out yet</p>}
            {q.later ? <p class="hint">{money(q.later)} more on the way · ready after {q.newOwner ? 'the item comes back' : 'pickup'}</p> : null}
          </> : <>
            <h2 class="pay-h">Where should your money go?</h2>
            {q.ready + q.later ? <div class="flash" style="margin:0 0 12px">{money(q.ready + q.later)} waiting for you</div> : null}
            <form method="post" action="/payout"><button class="btn pri full" type="submit">{u.stripe_account_id ? 'Finish setup' : 'Add a debit card or bank'}</button><p class="hint">~2 min with Stripe, Lendo's payments partner · it asks for your birthday, address and last 4 of your SSN (the law requires it to pay you) · no business needed</p>{detail ? <p class="hint">{detail}</p> : null}</form>
          </>}
      </section>
    </Layout>
  );
});
rentals.post('/payout/cash', requireUser, async (c) => {
  const u = c.get('user')!;
  if (!u.stripe_account_id || !(await payoutsReady(c.env, u.stripe_account_id).catch(() => false))) return c.redirect('/payout');
  const out = await cashOut(c.env, u);
  return c.redirect(out ? `/payout?sent=${out.sent}&fee=${out.fee}` : '/payout');
});
rentals.post('/payout', requireUser, async (c) => {
  const u = c.get('user')!;
  const r = await connectOnboardingUrl(c.env, u);
  if (!r) return c.redirect('/payout');
  return c.redirect(r.url, 303);
});

// ---------- Flags ----------
rentals.post('/flag', requireUser, async (c) => {
  const u = c.get('user')!; const f = await c.req.parseBody();
  const kind = String(f.kind) as FlagKind, target = String(f.id || '').slice(0, 64), back = String(f.back || '/');
  const safeBack = back.startsWith('/') && !back.startsWith('//') ? back : '/';
  let rental: string | null = f.rental ? String(f.rental).slice(0, 64) : null;
  /* must be able to see what they flag: a rental/message only by its parties */
  if (rental) { const r = await rentalById(c.env.DB, rental); if (!r || (r.owner_id !== u.id && r.renter_id !== u.id)) return c.notFound();
    if (kind === 'message') { const m = await c.env.DB.prepare('SELECT 1 FROM messages WHERE id = ? AND rental_id = ?').bind(target, rental).first(); if (!m) return c.notFound(); } }
  else if (kind === 'rental' || kind === 'message') return c.notFound();
  const fid = await createFlag(c.env, u, kind, target, String(f.reason || ''), String(f.note || '').trim().slice(0, 500), rental, c.executionCtx);
  return c.redirect(safeBack + (safeBack.includes('?') ? '&' : '?') + (fid ? 'flagged=1' : 'flagerr=1'));
});
