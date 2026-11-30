// Handoff = the bridge to the real world (Scott, 11/28): nobody shows up alone.
// 1 · the customer confirms the pickup time (reply OK) or requests another (owner YES/NO)
// 2 · pickup-day check to both (reply Y); 1 hour before, whoever hasn't confirmed is chased and the other is told
// 3 · "I'm here" with no word from the other for 15 min → chased on every channel; 25 min → no-show, logged for a person
// Tone: respectful = on time. No "running late" or "on my way" features (privacy, and late isn't normal here).
import type { Env, Rental, User, Listing } from './env';
import { textUser, reachAll } from './blooio';
import { addMessage, userById, listingById } from './db';
import { logEvent, logErr } from './log';
import { alsoFree, GOT_ASK, hm12, parseHM, payoutAsk, TIME_ASK } from './rentals';
import { sendInvites } from './invite';
import { backLine, readyLine, shortOf } from './shortname';
import { backDay, firstName, fmtDay, localToday, now, tzFor } from './util';

export const DAY_ASK = 'reply Y to confirm';
const OKISH = /^\W*(ok|okay|k|y|yes|yep|yeah|yup|confirm|confirmed|sounds good|works|got it|see you then|👍)\W*$/i;

type P = { owner: User; renter: User; listing: Listing };
async function people(env: Env, r: Rental): Promise<P | null> {
  const [owner, renter, listing] = await Promise.all([userById(env.DB, r.owner_id), userById(env.DB, r.renter_id), listingById(env.DB, r.listing_id)]);
  return owner && renter && listing ? { owner, renter, listing } : null;
}
export function spotOf(r: Rental, owner: User): string {
  if (r.meet_spot) return r.meet_spot;
  try { const s = JSON.parse((owner as any).pickup_spots || '[]') as string[]; if (s.length === 1) return s[0]; } catch {}
  return owner.cross_streets || ''; /* always say where (Scott, 11/28): the owner's cross streets when no spot was picked */
}
const at = (r: Rental, owner: User) => { const s = spotOf(r, owner); return s ? ' at ' + s : ''; };
const whenLine = (r: Rental) => `pickup ${fmtDay(r.start_day)} ${hm12(r.pickup_time!)} · back ${fmtDay(backDay(r.end_day))} ${hm12(r.return_time || r.pickup_time!)}`;
const set = (env: Env, id: string, sql: string, ...b: unknown[]) => env.DB.prepare(`UPDATE rentals SET ${sql}, updated_at = ? WHERE id = ?`).bind(...b, now(), id).run().catch(e => logErr(env.DB, 'handoff update', e, { rental: id }));
const open = (env: Env, col: 'owner_id' | 'renter_id', uid: string, extra: string) =>
  env.DB.prepare(`SELECT * FROM rentals WHERE ${col} = ? AND status = 'confirmed' AND ${extra} ORDER BY start_day, updated_at DESC LIMIT 1`).bind(uid).first<Rental>().catch(() => null);
/* a bare time, or one in a short ask: "3pm", "can we do 3:30?", "how about 5 instead" */
function timePlace(text: string): { t: string; place: string | null } | null {
  const m = text.trim().match(/^(.{1,40}?)(?:\s+at\s+|\s*[,·@]\s*)(.{3,80})$/i);
  if (m) { const t = timeIn(m[1]); if (t && !parseHM(m[2].replace(/\s*(pm|am)\b/i, '$1').trim())) return { t, place: m[2].replace(/[.!]+$/, '').trim() }; }
  const t = timeIn(text); return t ? { t, place: null } : null;
}
function timeIn(text: string): string | null {
  const t = text.toLowerCase().replace(/[?!.]/g, ' ').replace(/\b(can|could|we|do|how|what|about|request|make|it|let'?s|instead|please|pls|at|around|maybe|i|would|prefer|time|is|ok|works|better)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length <= 8 ? parseHM(t) : null;
}

/* the customer confirmed the time — by text (OK) or the rental page's button */
export async function confirmTime(env: Env, r: Rental, via: string): Promise<boolean> {
  if (r.status !== 'confirmed' || !r.pickup_time || r.time_ok_at) return false;
  const p = await people(env, r); if (!p) return false;
  await set(env, r.id, 'time_ok_at = ?, time_ask = NULL', now());
  await logEvent(env.DB, 'handoff.time_ok', { user: r.renter_id, rental: r.id, data: { t: r.pickup_time, via } });
  await addMessage(env, r.id, null, `${firstName(p.renter.name)} confirmed pickup ${fmtDay(r.start_day)} ${hm12(r.pickup_time)}`, 'system');
  await textUser(env, p.owner, `✓ ${firstName(p.renter.name)} confirmed pickup ${fmtDay(r.start_day)} ${hm12(r.pickup_time)}${at(r, p.owner)} · ${shortOf(p.listing)}`, 'pickup', r.id);
  await sendInvites(env, { ...r, time_ok_at: now() });
  return true;
}

/* a text from someone in a confirmed rental. true = handled here, nothing else to do with it */
/* One rule (Scott, 11/28): a short reply (OK, Y, YES, NO, 👍) answers the LAST thing Lendo asked this person, about THAT rental — never a guess
   across their rentals. `about` = the text being answered (a 👍 on an older text passes that text); default = the last text Lendo sent them */
export async function handoffText(env: Env, user: User, text: string, kw: string, about?: { body: string; rental_id: string | null } | null): Promise<boolean> {
  const yes = kw === 'YES' || kw === 'Y', no = kw === 'NO' || kw === 'N';
  const last = about || await env.DB.prepare(`SELECT body, rental_id FROM outbound_texts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`).bind(user.id).first<{ body: string; rental_id: string | null }>().catch(() => null);
  const asked = !last ? '' : last.body.includes(TIME_ASK) ? 'time' : last.body.includes(DAY_ASK) ? 'day' : /reply YES or NO/i.test(last.body) ? 'yesno' : '';
  const lastR = last?.rental_id ? await env.DB.prepare('SELECT * FROM rentals WHERE id = ?').bind(last.rental_id).first<Rental>().catch(() => null) : null;
  const ownerBusy = async () => !!(await env.DB.prepare(`SELECT 1 FROM rentals WHERE owner_id = ? AND status = 'held' LIMIT 1`).bind(user.id).first().catch(() => null)); /* a waiting request owns the owner's YES/NO */

  /* "Jeff marked it as picked up · don't have it? reply NO" → a person looks at it (the hold and the payout are undone by hand, never automatically) */
  if (no && last?.body.includes(GOT_ASK) && lastR && lastR.renter_id === user.id && lastR.status === 'picked_up') {
    if (await once(env, 'pickup.disputed', lastR.id)) {
      const p = await people(env, lastR);
      if (p) {
        await logEvent(env.DB, 'pickup.disputed_review', { user: user.id, rental: lastR.id, data: { owner: p.owner.id } });
        await addMessage(env, lastR.id, null, `${firstName(user.name)} says it hasn't been picked up · Lendo is checking`, 'system');
        await textUser(env, p.owner, `${firstName(user.name)} says the ${shortOf(p.listing)} hasn't been picked up yet · marked by mistake? Lendo will set it back`, 'pickup', lastR.id);
        await textUser(env, user, `Got it · Lendo is checking with ${firstName(p.owner.name)} · nothing stays on your card for a pickup that didn't happen`, 'pickup', lastR.id);
      }
    }
    return true;
  }

  /* owner answers a requested time */
  if ((yes || no) && asked === 'yesno') {
    const r = lastR && lastR.owner_id === user.id && lastR.status === 'confirmed' && lastR.time_ask ? lastR : null;
    if (r && !(await ownerBusy())) {
      const p = await people(env, r); if (!p) return false;
      const ask = r.time_ask!, nm = firstName(p.owner.name);
      if (yes) {
        await set(env, r.id, 'pickup_time = ?, return_time = ?, time_ask = NULL, time_ok_at = ?', ask, ask, now());
        const f = { ...r, pickup_time: ask, return_time: ask } as Rental;
        await logEvent(env.DB, 'rental.pickup_time', { user: user.id, rental: r.id, data: { t: ask, via: 'customer request, owner yes' } });
        await addMessage(env, r.id, null, `Pickup moved to ${hm12(ask)} · both agreed`, 'system');
        await textUser(env, p.renter, `${nm} said yes to ${hm12(ask)} · ${whenLine(f)}${at(f, p.owner)}`, 'pickup', r.id);
        await textUser(env, p.owner, `Set · ${whenLine(f)}`, 'pickup', r.id);
        await sendInvites(env, f); /* new time: same calendar events, updated */
      } else {
        await set(env, r.id, 'time_ask = NULL');
        await logEvent(env.DB, 'handoff.time_no', { user: user.id, rental: r.id, data: { asked: ask } });
        await textUser(env, p.renter, `${nm} can't do ${hm12(ask)} · pickup stays ${fmtDay(r.start_day)} ${hm12(r.pickup_time!)} · ${TIME_ASK}`, 'pickup', r.id);
      }
      return true;
    }
  }

  /* pickup-day check: Y from either side */
  if (OKISH.test(text) && asked === 'day' && lastR?.status === 'confirmed') {
    for (const [col, mine] of [['renter_id', 'renter_ready_at'], ['owner_id', 'owner_ready_at']] as const) {
      const r = lastR[col] === user.id && lastR.pickup_time && !lastR[mine] ? lastR : null;
      if (!r) continue;
      if (col === 'owner_id' && (yes || no) && await ownerBusy()) continue;
      const p = await people(env, r); if (!p) continue;
      await set(env, r.id, `${mine} = ?`, now());
      if (col === 'renter_id' && !r.time_ok_at) { await set(env, r.id, 'time_ok_at = ?', now()); await sendInvites(env, r); }
      await logEvent(env.DB, 'handoff.ready', { user: user.id, rental: r.id, data: { who: col === 'owner_id' ? 'owner' : 'customer' } });
      const other = col === 'owner_id' ? p.renter : p.owner;
      await textUser(env, other, `✓ ${firstName(user.name)} confirmed today ${hm12(r.pickup_time!)}${at(r, p.owner)}`, 'pickup', r.id);
      return true;
    }
  }

  /* return-day check: the customer's Y tells the owner */
  if (OKISH.test(text) && asked === 'day') {
    const r = lastR && lastR.renter_id === user.id && lastR.status === 'picked_up' ? lastR : null;
    if (r && await env.DB.prepare(`SELECT 1 FROM events WHERE kind = 'handoff.returncheck' AND rental_id = ? LIMIT 1`).bind(r.id).first().catch(() => null) && await once(env, 'handoff.return_ok', r.id)) {
      const p = await people(env, r); const rt = r.return_time || r.pickup_time;
      if (p) await textUser(env, p.owner, `✓ ${firstName(p.renter.name)} confirmed: the ${shortOf(p.listing)} comes back today${rt ? ' ' + hm12(rt) : ''}${at(r, p.owner)}`, 'pickup', r.id);
      return true;
    }
  }

  /* customer: OK = confirm the time; a time = request another */
  if (OKISH.test(text)) return asked === 'time' && lastR && lastR.renter_id === user.id ? confirmTime(env, lastR, 'text') : false;
  { const r = lastR && lastR.renter_id === user.id && lastR.status === 'confirmed' && lastR.pickup_time && !lastR.time_ok_at ? lastR : await open(env, 'renter_id', user.id, 'pickup_time IS NOT NULL AND time_ok_at IS NULL');
    if (r) {
      const t = timeIn(text);
      if (t && t !== r.pickup_time) {
        const p = await people(env, r); if (!p) return false;
        await set(env, r.id, 'time_ask = ?', t);
        await logEvent(env.DB, 'handoff.time_ask', { user: user.id, rental: r.id, data: { asked: t, was: r.pickup_time } });
        await addMessage(env, r.id, user.id, `Could we do ${hm12(t)} instead of ${hm12(r.pickup_time!)}?`, 'text');
        await textUser(env, p.owner, `${firstName(p.renter.name)} requests ${hm12(t)} instead of ${hm12(r.pickup_time!)} · ${shortOf(p.listing)} ${fmtDay(r.start_day)} · reply YES or NO`, 'pickup', r.id);
        await textUser(env, p.renter, `Asked ${firstName(p.owner.name)} for ${hm12(t)} · it stays ${hm12(r.pickup_time!)} unless ${firstName(p.owner.name)} says yes`, 'pickup', r.id);
        return true;
      }
    } }

  /* no time yet and the customer texts one → the owner is asked YES or NO */
  { const t = timeIn(text);
    if (t) { const r = await open(env, 'renter_id', user.id, 'pickup_time IS NULL');
      if (r) { const p = await people(env, r); if (!p) return false;
        await set(env, r.id, 'time_ask = ?', t);
        await logEvent(env.DB, 'handoff.time_ask', { user: user.id, rental: r.id, data: { asked: t, was: null } });
        await addMessage(env, r.id, user.id, `Pickup ${fmtDay(r.start_day)} at ${hm12(t)}?`, 'text');
        await textUser(env, p.owner, `${firstName(p.renter.name)} can pick up the ${shortOf(p.listing)} ${fmtDay(r.start_day)} at ${hm12(t)}${at(r, p.owner)} · reply YES or NO`, 'pickup', r.id);
        await textUser(env, p.renter, `Asked ${firstName(p.owner.name)} for ${fmtDay(r.start_day)} ${hm12(t)} · you'll get a text when it's a yes`, 'pickup', r.id);
        return true; } } }

  /* owner said YES without a time and now texts one ("6pm") → it's set, and the customer is asked to confirm */
  { const tp = timePlace(text), t = tp?.t;
    if (t) { const r = await open(env, 'owner_id', user.id, 'pickup_time IS NULL');
      if (r) { const p = await people(env, r); if (!p) return false;
        await set(env, r.id, 'pickup_time = ?, return_time = ?, time_ask = NULL, meet_spot = COALESCE(?, meet_spot)', t, t, tp!.place);
        const f = { ...r, pickup_time: t, return_time: t, meet_spot: tp!.place || r.meet_spot } as Rental;
        await logEvent(env.DB, 'rental.pickup_time', { user: user.id, rental: r.id, data: { t, via: 'owner text' } });
        await addMessage(env, r.id, null, `${firstName(p.owner.name)} set pickup ${fmtDay(r.start_day)} ${hm12(t)}`, 'system');
        await textUser(env, p.renter, `${firstName(p.owner.name)} set ${whenLine(f)}${at(f, p.owner)} · ${TIME_ASK}`, 'pickup', r.id);
        await textUser(env, p.owner, `Set · ${whenLine(f)} · ${firstName(p.renter.name)} is asked to confirm`, 'pickup', r.id);
        await payoutAsk(env, f).catch(() => 0);
        return true; } } }
  return false;
}

const once = async (env: Env, kind: string, rid: string) => {
  if (await env.DB.prepare('SELECT 1 FROM events WHERE kind = ? AND rental_id = ? LIMIT 1').bind(kind, rid).first().catch(() => null)) return false;
  await logEvent(env.DB, kind, { rental: rid }); return true;
};
const localMin = (lng?: number | null) => { const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: tzFor(lng), hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':').map(Number); return (h % 24) * 60 + m; };

/* no pickup time yet (Scott, 11/28: people won't look at the rental page): ask by text, taking turns —
   the owner was asked right after the YES; then the customer, then the owner, then the customer (on every channel).
   Gap: 20 min when pickup is today or tomorrow, else 2 hours. Not between 9pm and 8am. Stops once a time is set */
export async function timeChase(env: Env, onlyCustomerNow?: Rental): Promise<number> {
  const rows = onlyCustomerNow ? [onlyCustomerNow as Rental & { llng?: number | null }] : (await env.DB.prepare(`SELECT r.*, l.lng llng FROM rentals r JOIN listings l ON l.id = r.listing_id WHERE r.status = 'confirmed' AND r.pickup_time IS NULL AND r.time_ask IS NULL AND r.start_day >= date('now', '-1 day')`).all<Rental & { llng: number | null }>().catch(() => ({ results: [] as (Rental & { llng: number | null })[] }))).results;
  let n = 0;
  for (const r of rows) { try {
    const today = localToday(r.llng), nowM = localMin(r.llng);
    if (r.start_day < today || (!onlyCustomerNow && (nowM < 8 * 60 || nowM >= 21 * 60))) continue;
    const asks = (await env.DB.prepare(`SELECT COUNT(*) c, MAX(at) t FROM events WHERE kind = 'handoff.timechase' AND rental_id = ?`).bind(r.id).first<{ c: number; t: number | null }>())!;
    if (asks.c >= 3) continue;
    const soon = r.start_day <= backDay(today), gap = (soon ? 20 : 120) * 60000, since = asks.t || r.updated_at || 0;
    if (!onlyCustomerNow && now() - since < gap) continue;
    const p = await people(env, r); if (!p) continue;
    const toCustomer = onlyCustomerNow ? true : asks.c % 2 === 0, item = shortOf(p.listing), day = fmtDay(r.start_day), where = spotOf(r, p.owner);
    await logEvent(env.DB, 'handoff.timechase', { rental: r.id, data: { to: toCustomer ? 'customer' : 'owner', round: asks.c + 1 } });
    const msg = toCustomer
      ? `No pickup time yet for the ${item} ${day}${where ? ' · pickup at ' + where : ''} · reply a time that works for you, like 6pm, and ${firstName(p.owner.name)} gets a YES or NO`
      : `${firstName(p.renter.name)} needs a pickup time for your ${item} ${day} · reply a time and place, like "6pm at ${where || 'Kane & Clinton'}"`;
    if (asks.c >= 2) await reachAll(env, toCustomer ? p.renter : p.owner, msg, r.id); else await textUser(env, toCustomer ? p.renter : p.owner, msg, 'pickup', r.id);
    n++;
  } catch (e) { await logErr(env.DB, 'time chase', e, { rental: r.id }); } }
  return n;
}

/* cron (every 5 min): pickup-day check, the 1-hour chase, and no-shows */
export async function handoffTick(env: Env): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT r.*, l.lng llng FROM rentals r JOIN listings l ON l.id = r.listing_id WHERE r.status = 'confirmed' AND r.pickup_time IS NOT NULL AND r.start_day >= date('now', '-1 day') AND r.start_day <= date('now', '+1 day')`).all<Rental & { llng: number | null }>().catch(() => ({ results: [] as (Rental & { llng: number | null })[] }))).results;
  let n = await timeChase(env);
  for (const r of rows) { try {
    if (r.start_day !== localToday(r.llng)) continue;
    const [ph, pm] = r.pickup_time!.split(':').map(Number), pick = ph * 60 + pm, nowM = localMin(r.llng), until = pick - nowM;
    const p = await people(env, r); if (!p) continue;
    const item = shortOf(p.listing), o = firstName(p.owner.name), cu = firstName(p.renter.name), t = hm12(r.pickup_time!), where = at(r, p.owner);
    /* the owner's other items free those days, offered once to the customer: in the morning text, or the 1-hour one when the morning was skipped (Scott, 11/30) */
    const also = async () => { const xs = await alsoFree(env, r).catch(() => [] as string[]); return xs.length && await once(env, 'handoff.also', r.id) ? ` · also free from ${o}: ${xs.join(', ')} · add one ${env.APP_URL}/r/${r.id}` : ''; };
    /* 1 · the day's check: from 9am, or 3 hours before an early pickup (never before 7am) */
    if (until > 60 && nowM >= Math.max(7 * 60, Math.min(9 * 60, pick - 180)) && await once(env, 'handoff.daycheck', r.id)) {
      if (r.time_ok_at && now() - r.time_ok_at < 4 * 3600e3) { await set(env, r.id, 'owner_ready_at = COALESCE(owner_ready_at, ?), renter_ready_at = COALESCE(renter_ready_at, ?)', now(), now()); continue; } /* both just agreed the time: no second ask */
      await textUser(env, p.owner, `Today ${t}${where}: ${cu} picks up the ${item} · ${readyLine(p.listing)} · ${DAY_ASK}`, 'pickup', r.id);
      await textUser(env, p.renter, `Today ${t}${where}: pick up the ${item} from ${o} · be on time${await also()} · ${DAY_ASK}`, 'pickup', r.id);
      n += 2; continue;
    }
    /* 2 · one hour before (or right away for a pickup set under an hour out): everyone gets a reminder (Scott, 11/28).
       Whoever hasn't confirmed today is asked to, on every channel, and the other is told */
    if (until <= 60 && until > 5 && await once(env, 'handoff.hour', r.id)) {
      const f = (await env.DB.prepare('SELECT * FROM rentals WHERE id = ?').bind(r.id).first<Rental>()) || r;
      const inn = until >= 55 ? 'in 1 hour' : `in ${Math.round(until / 5) * 5} min`;
      for (const [me, other, ready] of [[p.owner, p.renter, f.owner_ready_at], [p.renter, p.owner, f.renter_ready_at]] as const) {
        const mine = me.id === r.owner_id ? `${cu} picks up the ${item} ${inn}: ${t}${where} · ${readyLine(p.listing)}` : `Pick up the ${item} from ${o} ${inn}: ${t}${where} · be on time${await also()}`;
        if (ready) { await textUser(env, me, mine, 'pickup', r.id); n++; continue; }
        await reachAll(env, me, `${mine} · ${DAY_ASK}`, r.id);
        await textUser(env, other, `${firstName(me.name)} hasn't confirmed today's ${t} pickup yet · text here before heading out`, 'pickup', r.id);
        n += 2;
      }
      continue;
    }
    /* 3 · no-show: one person said "I'm here", nothing from the other since */
    if (until <= -10) {
      const here = (await env.DB.prepare(`SELECT sender_id, MIN(created_at) t FROM messages WHERE rental_id = ? AND sender_id IS NOT NULL AND body LIKE 'I%m here%' AND created_at > ? GROUP BY sender_id`).bind(r.id, now() - 6 * 3600e3).all<{ sender_id: string; t: number }>()).results;
      if (here.length !== 1) continue; /* nobody there, or both there */
      const waiting = here[0].sender_id === r.owner_id ? p.owner : p.renter, missing = waiting.id === r.owner_id ? p.renter : p.owner, since = here[0].t;
      const word = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM messages WHERE rental_id = ?1 AND sender_id = ?2 AND created_at > ?3) + (SELECT COUNT(*) FROM inbound_texts WHERE user_id = ?2 AND created_at > ?3) n`).bind(r.id, missing.id, since).first<{ n: number }>().catch(() => null);
      if (word?.n) continue;
      const mins = (now() - since) / 60000;
      if (mins >= 15 && await once(env, 'handoff.chase', r.id)) { await reachAll(env, missing, `${firstName(waiting.name)} is${where || ' there'} now, waiting ${missing.id === r.owner_id ? 'to pick up' : 'to hand over'} the ${item} · reply here right away`, r.id); n++; }
      else if (mins >= 25 && await once(env, 'handoff.noshow', r.id)) {
        await logEvent(env.DB, 'handoff.noshow_review', { user: missing.id, rental: r.id, data: { missing: missing.id === r.owner_id ? 'owner' : 'customer', waited_min: Math.round(mins) } });
        await addMessage(env, r.id, null, `${firstName(missing.name)} didn't show · Lendo is on it`, 'system');
        await textUser(env, waiting, missing.id === r.owner_id
          ? `No word from ${o} · that's not OK on Lendo · you get a full refund, Lendo is on it`
          : `No word from ${cu} · that's not OK on Lendo · you keep the rent, Lendo is on it`, 'pickup', r.id);
        n++;
      }
    }
  } catch (e) { await logErr(env.DB, 'handoff tick', e, { rental: r.id }); } }
  return n;
}

/* return day (Scott, 11/28): the customer gets one text from 9am local (3h before an early return, never before 7am): time, place, bring it back clean (+ charged/fueled where it applies), on time */
export async function returnTick(env: Env): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT r.*, l.lng llng FROM rentals r JOIN listings l ON l.id = r.listing_id WHERE r.status = 'picked_up' AND r.end_day >= date('now', '-2 day') AND r.end_day <= date('now', '+1 day')`).all<Rental & { llng: number | null }>().catch(() => ({ results: [] as (Rental & { llng: number | null })[] }))).results;
  let n = 0;
  for (const r of rows) { try {
    if (backDay(r.end_day) !== localToday(r.llng)) continue;
    const rt = r.return_time || r.pickup_time, nowM = localMin(r.llng), due = rt ? +rt.split(':')[0] * 60 + +rt.split(':')[1] : 18 * 60;
    if (nowM < Math.max(7 * 60, Math.min(9 * 60, due - 180)) || nowM > due || !(await once(env, 'handoff.returncheck', r.id))) continue;
    const p = await people(env, r); if (!p) continue;
    await textUser(env, p.renter, `Back today${rt ? ' ' + hm12(rt) : ''}${at(r, p.owner)}: the ${shortOf(p.listing)} to ${firstName(p.owner.name)} · ${backLine(p.listing)} · be on time · ${DAY_ASK}`, 'pickup', r.id);
    n++;
  } catch (e) { await logErr(env.DB, 'return tick', e, { rental: r.id }); } }
  return n;
}

/* .ics for the rental page's "Add to calendar": pickup and return, local (floating) times */
export function rentalIcs(r: Rental, title: string, where: string, url: string): string {
  const d = (day: string, hm: string) => day.replace(/-/g, '') + 'T' + hm.replace(':', '') + '00';
  const end = (hm: string) => { const [h, m] = hm.split(':').map(Number), x = Math.min(23 * 60 + 59, h * 60 + m + 15); return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); };
  const esc = (s: string) => s.replace(/([,;\\])/g, '\\$1').replace(/\n/g, ' ');
  const ev = (uid: string, what: string, day: string, hm: string) => ['BEGIN:VEVENT', `UID:${uid}@lendo.co`, `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`, `DTSTART:${d(day, hm)}`, `DTEND:${d(day, end(hm))}`, `SUMMARY:${esc(what + ' · ' + title)}`, where ? `LOCATION:${esc(where)}` : '', `DESCRIPTION:${esc(url)}`, 'BEGIN:VALARM', 'TRIGGER:-PT60M', 'ACTION:DISPLAY', 'DESCRIPTION:Lendo', 'END:VALARM', 'END:VEVENT'].filter(Boolean).join('\r\n');
  const pt = r.pickup_time!, rt = r.return_time || pt;
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lendo//EN', ev(r.id + '-p', 'Lendo pickup', r.start_day, pt), ev(r.id + '-r', 'Lendo return', backDay(r.end_day), rt), 'END:VCALENDAR'].join('\r\n');
}
