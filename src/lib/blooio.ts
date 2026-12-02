import { emailFromText } from './email';
import { linqOn, linqSend } from './linq';
import { sendTwilioSms, twilioSmsOn } from './twiliosms';
// Blooio — iMessage (falls back to SMS on Blooio's side) for login codes and rental texts.
// Docs: https://docs.blooio.com  (POST {BASE}/chats/{phone}/messages  { text, attachments? })
import type { Env, User } from './env';
import { logEvent } from './log';
import { id, now } from './util';

export type TextCategory = 'login' | 'rental' | 'money' | 'pickup' | 'nudge' | 'milestone' | 'alert' | 'chat';
/* every text asks for a reply (Blooio pauses a conversation after 6 unanswered). Info-only texts end with a confirm ask; the reply is acked silently */
export const CONFIRM_ASK = 'Reply OK to confirm';
export const KEEP_ASK = '👍 this to keep updates coming';
const asksReply = (t: string) => /\breply\b|👍 this/i.test(t);
/* Lendo's own number as an sms: link (prefilled body); works on iPhone + Android */
/* Lendo's number for page markup that has no env (layout); set per request in loadUser */
export const site = { number: '', sms: '' }; /* sms = Android SMS number (10 digits) when Twilio SMS is on */
export const GIFT_TEXT = 'Free $5 gift card please';
export const smsHref = (env: Env, body: string) => `sms:+1${(env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10)}?&body=${encodeURIComponent(body)}`;

export async function sendRaw(env: Env, phone: string, text: string, attachments?: string[]): Promise<{ ok: boolean; message_id?: string; error?: string }> {
  if (linqOn(env)) return linqSend(env, phone, text, id('idem'));
  if (!env.BLOOIO_API_KEY) {
    console.log(`[blooio:dev] → ${phone}: ${text}${attachments?.length ? ' [+' + attachments.length + ' attachment]' : ''}`);
    return { ok: true, message_id: 'dev_' + id() };
  }
  const url = `${env.BLOOIO_API_BASE.replace(/\/$/, '')}/chats/${encodeURIComponent(phone)}/messages`;
  const body: Record<string, unknown> = { text };
  if (attachments?.length) body.attachments = attachments;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.BLOOIO_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': id('idem') },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    console.error('blooio send failed', res.status, t);
    return { ok: false, error: `${res.status} ${t}` };
  }
  const j = (await res.json().catch(() => ({}))) as any;
  return { ok: true, message_id: j.message_id || j.id || j.data?.message_id || j.data?.id || (j.messages?.[0]?.id) || undefined };
}

// texts actually sent to this user since their last text or tapback to Lendo (web inbox doesn't count)
export async function textStreak(env: Env, uid: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) n FROM outbound_texts WHERE user_id = ?1 AND provider_id IS NOT NULL AND created_at > COALESCE((SELECT MAX(created_at) FROM inbound_texts WHERE user_id = ?1 AND via IN ('text', 'tap')), 0)`).bind(uid).first<{ n: number }>().catch(() => null);
  return r?.n || 0;
}
/* how many texts in a row this person can get before they respond. Blooio's tiers (docs.blooio.com/guides/messaging-safety):
   new 3 · 1+ written reply 4 · 3+ replies on 2+ days 6 · 10+ replies on 3+ days in a thread 7+ days old 8. Linq has no hard cap; 6 keeps it polite */
export async function textAllowance(env: Env, uid: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT date(created_at / 1000, 'unixepoch')) d, MIN(created_at) first FROM inbound_texts WHERE user_id = ? AND via = 'text'`).bind(uid).first<{ n: number; d: number; first: number | null }>().catch(() => null);
  const n = r?.n || 0, d = r?.d || 0;
  if (linqOn(env)) return n ? 4 : 2; /* (Scott, 11/28) 2 strikes for someone who never wrote back; 4 once they have — a rental burst (request, yes, pickup) is several texts in a row */ /* two strikes (Scott, 11/28): 2 unanswered Linq texts in a row, then the next goes by SMS + email until they reply. Keeps the iMessage line healthy (Linq judges one-sided chats) */
  return n >= 10 && d >= 3 && now() - (r?.first || now()) >= 7 * 86400e3 ? 8 : n >= 3 && d >= 2 ? 6 : n >= 1 ? 4 : 3;
}
export async function textsPaused(env: Env, user: User): Promise<boolean> {
  return user.sms_ok === 0 || (await textStreak(env, user.id)) >= (await textAllowance(env, user.id));
}
/* a tapback (👍 on a Lendo text) counts as a response: it resets the run of unanswered texts */
export async function recordTap(env: Env, uid: string, what: string) {
  await env.DB.prepare('INSERT INTO inbound_texts (id, user_id, body, via, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), uid, what.slice(0, 80), 'tap', now()).run().catch(() => 0);
}
export const TAP_RE = /^(Liked|Loved|Emphasized|Laughed at|Disliked|Questioned|Reacted\s.+\sto)\s[“"]/i;

const WORTH = new Set<TextCategory>(['rental', 'money', 'pickup', 'chat', 'alert']); /* worth a second channel (alerts = ones the person turned on); nudges/milestones never chase. Never count on the web inbox: people don't see it (Scott, 11/28) */
const row = (env: Env, user: User, text: string, category: TextCategory, rentalId: string | undefined, pid: string | null) =>
  env.DB.prepare('INSERT INTO outbound_texts (id, user_id, body, category, rental_id, provider_id, created_at) VALUES (?,?,?,?,?,?,?)').bind(id('t'), user.id, text, category, rentalId ?? null, pid, now()).run();

// Text a user and log it so the Inbox page shows "what we text you".
/* Scott 12/2: simple links, not big preview cards. iPhones only build a preview card when a link is the first or last thing in the text; a period after it keeps it a plain blue link */
export function plainLink(t: string) { return t.replace(/(https?:\/\/\S*[^\s.,!?:;)])\s*$/, '$1.'); }

export async function textUser(env: Env, user: User, text: string, category: TextCategory, rentalId?: string, opt?: { emailed?: boolean }) {
  const mail: typeof emailFromText = opt?.emailed ? async () => ({ ok: true }) : emailFromText; /* already emailed alongside this text: no second email */
  if ((category === 'nudge' && !user.nudges) || (!user.texts && category !== 'login')) { await logEvent(env.DB, 'text.suppressed', { user: user.id, rental: rentalId, data: { category, why: !user.texts ? 'STOP' : 'nudges off', body: text.slice(0, 300) } }); return; }
  /* left the optional rental-texts box unchecked: only login codes by text; what matters goes by email, all of it shows in the web inbox */
  if (user.sms_ok === 0 && category !== 'login') {
    await logEvent(env.DB, 'text.suppressed', { user: user.id, rental: rentalId, data: { category, why: 'no text opt-in', body: text.slice(0, 300) } });
    await row(env, user, text, category, rentalId, null);
    if (WORTH.has(category)) await mail(env, user, text, rentalId, 'Sent by email because rental texts are off for your number · turn them on by texting OK to Lendo');
    return { ok: false, error: 'optout' };
  }
  if ((user as any).android && twilioSmsOn(env) && !linqOn(env)) { /* Linq does its own SMS fallback */
    const r2 = await sendTwilioSms(env, user.phone, plainLink(text));
    if (!r2.ok) await logEvent(env.DB, 'text.failed', { user: user.id, rental: rentalId, data: { category, via: 'twilio', err: String(r2.error).slice(0, 300), body: text.slice(0, 300) } });
    await row(env, user, text, category, rentalId, r2.message_id ?? null);
    return r2;
  }
  const streak = await textStreak(env, user.id), allow = await textAllowance(env, user.id), left = allow - streak;
  /* allowance used or the Linq line is limited: never just hold. What matters goes out another way right now (SMS line + email); nudges/milestones just don't go (the web inbox is a record, not a notification) */
  const lineDown = linqOn(env) && await linqLimited(env);
  if ((left <= 0 || lineDown) && category !== 'login') {
    const via = WORTH.has(category) ? await fallback(env, user, text, rentalId, mail, lineDown ? 'line' : 'streak') : 'held';
    await logEvent(env.DB, 'text.suppressed', { user: user.id, rental: rentalId, data: { category, why: lineDown ? 'iMessage line delivery limited' : `waiting for a response (${streak} of ${allow} unanswered)`, went: via, body: text.slice(0, 300) } });
    await row(env, user, text, category, rentalId, null); /* still shows in the web inbox */
    return { ok: false, error: 'streak', via };
  }
  /* ask for a response only when it's needed: the last text they can get asks for a 👍 (one tap resets the count). Decisions already say "reply YES or NO" */
  if (!user.replied) text = text.replace(/https?:\/\/\S+/g, '').replace(/\s{2,}/g, ' ').trim() + (asksReply(text) ? '' : ' (Reply OK to get links + updates here.)'); /* links unlock after a written reply */
  else if (left <= 1 && category !== 'login' && !asksReply(text)) text = text + ' · ' + KEEP_ASK;
  const r = await sendRaw(env, user.phone, plainLink(text));
  if (!r.ok) { console.warn('text not sent', user.id, category, r.error); await logEvent(env.DB, 'text.failed', { user: user.id, rental: rentalId, data: { category, err: String(r.error).slice(0, 300), body: text.slice(0, 300) } });
    /* the provider refused (opted out on Linq, rate limit, line limited, any error): same fallback, never just dropped */
    if (WORTH.has(category)) await fallback(env, user, text, rentalId, mail, 'failed'); }
  await row(env, user, text, category, rentalId, r.message_id ?? null);
  return r;
}

/* Linq line state from its phone_number.status_updated webhook (settings.linq_state); DELIVERY_LIMITED/FLAGGED → everything goes by SMS + email */
export async function linqLimited(env: Env): Promise<boolean> {
  const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'linq_state'`).first<{ value: string }>().catch(() => null);
  return /DELIVERY_LIMITED|FLAGGED|CRITICAL/i.test(r?.value || '');
}
/* second channel: Twilio SMS line + email (Scott, 11/28: both). Returns where it went */
/* streak (waiting on a reply): email only, so the conversation never jumps to the other number (Scott, 11/28). Failed send or line limited: SMS line + email */
async function fallback(env: Env, user: User, text: string, rentalId: string | undefined, mail: typeof emailFromText, why: 'streak' | 'line' | 'failed'): Promise<string> {
  const went: string[] = [];
  if (twilioSmsOn(env) && why !== 'streak') { const r2 = await sendTwilioSms(env, user.phone, plainLink(text.replace(/ · (Reply OK[^·]*|👍 this[^·]*)$/i, ''))); if (r2.ok) went.push('sms'); else await logEvent(env.DB, 'text.failed', { user: user.id, rental: rentalId, data: { via: 'twilio', err: String(r2.error).slice(0, 300), body: text.slice(0, 300) } }); }
  if (user.email) { const e = await mail(env, user, text, rentalId, why === 'streak' ? 'Sent by email too because texts to you are waiting on a reply · reply to any Lendo text to get them by iMessage again' : 'Sent by email too because a text to you might not have gone through'); if (e.ok) went.push('email'); }
  return went.join('+') || 'held';
}

/* must-reach texts (handoff: someone is waiting): the usual text AND the SMS line AND email, whatever the allowance says */
export async function reachAll(env: Env, user: User, text: string, rentalId?: string) {
  if (!user.texts) return;
  const r = await textUser(env, user, text, 'pickup', rentalId, { emailed: true }) as { ok?: boolean; via?: string } | undefined;
  if (r && /sms|email/.test(r.via || '')) return; /* textUser already used the second channel */
  await fallback(env, user, text, rentalId, emailFromText, 'failed');
}

// Inbound webhook payload shapes seen in Blooio docs differ by version; normalize both.
export function parseInbound(j: any): { event: string; from: string; text: string; messageId?: string } | null {
  if (!j) return null;
  const event = j.event || j.type || j.data?.type || '';
  const d = j.data || j;
  if (d.direction && d.direction !== 'inbound') return null;
  const from = d.sender || d.external_id || d.from || d.contact?.identifier || d.handle || '';
  const text = d.text || d.body || '';
  if (!from) return null;
  return { event, from: String(from), text: String(text || ''), messageId: d.message_id || j.message_id };
}
