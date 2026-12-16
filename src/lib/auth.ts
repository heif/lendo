import { smsDigits, twilioSmsOn, sendTwilioSms } from './twiliosms';
import { linqOn } from './linq';
import type { Context, MiddlewareHandler } from 'hono';
import { logEvent } from './log';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Env, User, Vars } from './env';
import { ensureUser } from './db';
import { sendRaw, site } from './blooio';
import { id, now } from './util';

const SESSION_DAYS = 90;
const COOKIE = 'lendo_s';

export const loadUser: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  c.set('user', null); site.number = c.env.LENDO_NUMBER || ''; site.sms = smsDigits(c.env);
  const sid = getCookie(c, COOKIE);
  if (sid) {
    const row = await c.env.DB.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?')
      .bind(sid, now()).first<User>();
    if (row) {
      const owner = (c.env.ADMIN_PHONES || '').split(',').map(s => s.trim()).includes(row.phone);
      row.admin_level = owner ? 'owner' : row.admin_role === 'full' || row.admin_role === 'view' ? row.admin_role : null;
      row.admin = !!row.admin_level;
      const n = await c.env.DB.prepare(`SELECT
          (SELECT COUNT(*) FROM messages m JOIN rentals r ON r.id = m.rental_id LEFT JOIN thread_reads t ON t.rental_id = r.id AND t.user_id = ?1
            WHERE (r.owner_id = ?1 OR r.renter_id = ?1) AND m.sender_id IS NOT NULL AND m.sender_id != ?1 AND m.created_at > COALESCE(t.seen_at, 0))
        + (SELECT COUNT(*) FROM rentals WHERE owner_id = ?1 AND status = 'held') n,
          EXISTS(SELECT 1 FROM rentals WHERE owner_id = ?1 OR renter_id = ?1) any_r`).bind(row.id).first<{ n: number; any_r: number }>().catch(() => null);
      row.unread = n?.n || 0; row.has_rentals = n ? !!n.any_r : true; /* menu shows "Your rentals" only once there's one (Scott, 11/25) */
      const back = getCookie(c, AS_COOKIE);
      if (back) { const o = await c.env.DB.prepare('SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?').bind(back, now()).first<{ id: string; name: string | null }>().catch(() => null);
        /* the admin logged in again as themself (or the saved session ran out): no "Viewing as" (Scott, 11/27) */
        if (!o || o.id === row.id) deleteCookie(c, AS_COOKIE, { path: '/' }); else row.as_from = (o.name || 'admin').split(' ')[0]; }
      c.set('user', row);
    }
  }
  await next();
};

/* Log in as (owner admin only): a short session as that user; the admin's own session waits in lendo_as */
const AS_COOKIE = 'lendo_as';
export async function loginAs(c: Context<{ Bindings: Env; Variables: Vars }>, targetId: string): Promise<boolean> {
  const me = c.get('user'); const mine = getCookie(c, COOKIE);
  if (!me || me.admin_level !== 'owner' || !mine || getCookie(c, AS_COOKIE)) return false;
  const t = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(targetId).first<{ id: string }>(); if (!t || t.id === me.id) return false;
  const sid = id('s');
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').bind(sid, t.id, now() + 8 * 3600000).run();
  const o = { path: '/', httpOnly: true, sameSite: 'Lax' as const, secure: c.env.APP_URL.startsWith('https'), maxAge: 8 * 3600 };
  setCookie(c, AS_COOKIE, mine, o); setCookie(c, COOKIE, sid, o);
  await logEvent(c.env.DB, 'admin.login_as', { user: me.id, data: { as: t.id } });
  return true;
}
export async function backFromAs(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<boolean> {
  const back = getCookie(c, AS_COOKIE), cur = getCookie(c, COOKIE); if (!back) return false;
  if (cur) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(cur).run();
  setCookie(c, COOKIE, back, { path: '/', httpOnly: true, sameSite: 'Lax', secure: c.env.APP_URL.startsWith('https'), maxAge: SESSION_DAYS * 86400 });
  deleteCookie(c, AS_COOKIE, { path: '/' });
  await logEvent(c.env.DB, 'admin.login_as_back', { user: c.get('user')?.id ?? null });
  return true;
}

export const requireUser: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  if (!c.get('user')) {
    const nextUrl = c.req.path + (c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : '');
    return c.redirect('/login?next=' + encodeURIComponent(nextUrl));
  }
  await next();
};

// Twilio Verify sends + checks the code itself (SMS to any phone; no 10DLC registration needed)
const clean = (v?: string) => (v || '').replace(/^[\s"'`]+|[\s"'`]+$/g, '');  // pasted values sometimes keep quotes or spaces
export const twilioBasic = (env: Env): string | null => {
  const key = clean(env.TWILIO_API_KEY_SID), sec = clean(env.TWILIO_API_KEY_SECRET);
  if (key && sec) return 'Basic ' + btoa(`${key}:${sec}`);
  const sid = clean(env.TWILIO_ACCOUNT_SID), tok = clean(env.TWILIO_AUTH_TOKEN);
  return sid && tok ? 'Basic ' + btoa(`${sid}:${tok}`) : null;
};
const twilioOn = (env: Env) => !!(twilioBasic(env) && (env.TWILIO_VERIFY_SID || '').trim());
async function twilio(env: Env, path: string, body: Record<string, string>): Promise<any> {
  const r = await fetch(`https://verify.twilio.com/v2/Services/${(env.TWILIO_VERIFY_SID || '').trim()}/${path}`, { method: 'POST',
    headers: { authorization: twilioBasic(env)!, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString() });
  const j: any = await r.json().catch(() => ({}));
  return r.ok ? j : { error: j?.message || `twilio ${r.status}` };
}

// last 20 failed code sends (admin /admin/debug)
async function logFail(env: Env, phone: string, via: string, err: string) {
  try {
    const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'login_fails'`).first<{ value: string }>();
    await logEvent(env.DB, 'login.send_fail', { data: { phone, via, err: String(err).slice(0, 300) } });
    const list = r ? JSON.parse(r.value) : []; list.unshift({ t: new Date().toISOString(), phone: phone.slice(0, -4) + '••••', via, err: String(err).slice(0, 200) });
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('login_fails', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(list.slice(0, 20))).run();
  } catch {}
}
async function viaTwilio(env: Env, phone: string): Promise<{ ok: boolean; error?: string }> {
  const j = await twilio(env, 'Verifications', { To: phone, Channel: 'sms' });
  if (j.error) { await logFail(env, phone, 'twilio', j.error); return { ok: false, error: j.error }; }
  // keep any Blooio code valid too (moved to prev:)
  const old = await env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind(phone).first<{ code: string; expires_at: number }>();
  if (old && old.code !== 'twilio' && old.expires_at > now()) await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind('prev:' + phone, old.code, old.expires_at).run();
  await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind(phone, 'twilio', now() + 10 * 60 * 1000).run();
  return { ok: true };
}
export const smsFallback = twilioOn;

// Blooio (iMessage) first; Twilio SMS when Blooio refuses, or when the person asks for SMS ("didn't get it")
export const TEST_PHONE = '+15555555555', TEST_CODE = '555555';
export async function startLogin(env: Env, phone: string, via: 'auto' | 'sms' = 'auto'): Promise<{ ok: boolean; devCode?: string; error?: string; note?: string }> {
  /* test login (Scott, 11/25): (555) 555-5555 + code 555555 — 555 numbers can't receive texts, so nothing is sent; logged like any login */
  if (phone === TEST_PHONE) { await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind(phone, TEST_CODE, now() + 15 * 60 * 1000).run(); await logEvent(env.DB, 'login.start', { data: { phone: '…5555', via: 'test' } }).catch(() => {}); return { ok: true, note: 'Test number · the code is 555555' }; }
  // SMS asked for: if Twilio can't send, keep them on the code screen (the iMessage code still works)
  if (via === 'sms' && twilioOn(env)) { const t = await viaTwilio(env, phone); return t.ok ? t : { ok: true, note: 'SMS isn’t available right now — use the code from your iMessage text' }; }
  await logEvent(env.DB, 'login.start', { data: { phone: '…' + phone.slice(-4), via } }).catch(() => {}); /* see sign-up attempts in the admin log */
  const code = String(Math.floor(100000 + Math.random() * 900000));
  // the previous unexpired code stays valid (resend + autofill of the first text): kept as a 'prev:' row
  const old = await env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind(phone).first<{ code: string; expires_at: number }>();
  if (old && old.code !== 'twilio' && old.expires_at > now()) await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind('prev:' + phone, old.code, old.expires_at).run();
  await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)')
    .bind(phone, code, now() + 15 * 60 * 1000).run();
  /* with Linq, codes go by the Twilio SMS line (Ray @ Linq, 11/25): no cold texts on the iMessage line, no use of its 200-contact cap,
     and phones treat SMS codes as verification texts (autofill). If Twilio fails, fall back to the iMessage line */
  if (linqOn(env) && twilioSmsOn(env)) {
    const t = await sendTwilioSms(env, phone, `${code} is your Lendo code. Reply STOP to opt out`);
    if (t.ok) { await logEvent(env.DB, 'login.code', { data: { phone: '…' + phone.slice(-4), via: 'twilio sms' } }).catch(() => {}); return { ok: true }; }
    await logFail(env, phone, 'twilio sms', t.error || 'unknown');
  }
  const r = await sendRaw(env, phone, `${code} is your Lendo code. Save contact + reply OK so rental texts reach you`);
  if (!r.ok) {
    await logFail(env, phone, 'blooio', r.error || 'unknown');
    // Blooio sometimes reports an error but delivers anyway: try SMS, and either way show the code screen
    if (twilioOn(env)) { const t = await viaTwilio(env, phone); if (t.ok) return t; }
    if (!(r.error || '').includes('conversation_awaiting_reply')) return { ok: true, note: 'If no text arrives in a minute, tap “Text me a new code”' };
    if ((r.error || '').includes('conversation_awaiting_reply')) return { ok: false, error: `Texts to this number are paused until you reply. Find the thread from ${env.LENDO_NUMBER} (check Unknown Senders), reply OK, then try again` };
    return { ok: false, error: r.error };
  }
  return { ok: true, devCode: env.BLOOIO_API_KEY || linqOn(env) || twilioSmsOn(env) ? undefined : code }; /* the code is only ever shown on screen in local dev (no texting provider at all) */
}

export async function finishLogin(c: Context<{ Bindings: Env; Variables: Vars }>, phone: string, code: string): Promise<User | null> {
  const row = await c.env.DB.prepare('SELECT * FROM otp_codes WHERE phone = ?').bind(phone).first<{ code: string; expires_at: number; attempts: number }>();
  if (!row || row.expires_at < now() || row.attempts >= 8) return null;
  const prev = await c.env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind('prev:' + phone).first<{ code: string; expires_at: number }>();
  const typed = code.replace(/\D/g, '');
  const prevOk = !!(prev && prev.expires_at > now() && typed === prev.code);
  const ok = prevOk || (row.code === 'twilio' && twilioOn(c.env)
    ? (await twilio(c.env, 'VerificationCheck', { To: phone, Code: typed })).status === 'approved'
    : typed === row.code);
  if (!ok) {
    await c.env.DB.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ?').bind(phone).run();
    await logEvent(c.env.DB, 'login.bad_code', { data: { phone } });
    return null;
  }
  await c.env.DB.prepare('DELETE FROM otp_codes WHERE phone IN (?, ?)').bind(phone, 'prev:' + phone).run();
  const user = await ensureUser(c.env.DB, phone);
  const sid = id('s');
  const exp = now() + SESSION_DAYS * 86400000;
  deleteCookie(c, AS_COOKIE, { path: '/' }); /* a real login ends any "log in as" */
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').bind(sid, user.id, exp).run();
  await logEvent(c.env.DB, 'login', { user: user.id, data: { ua: (c.req.header('user-agent') || '').slice(0, 160), ip_country: (c.req.raw as any).cf?.country ?? null, ip_region: (c.req.raw as any).cf?.region ?? null, ip_lat: Math.round(parseFloat((c.req.raw as any).cf?.latitude) * 10) / 10 || null, ip_lng: Math.round(parseFloat((c.req.raw as any).cf?.longitude) * 10) / 10 || null } });
  if (/Android/i.test(c.req.header('user-agent') || '')) await c.env.DB.prepare('UPDATE users SET android = 1 WHERE id = ?').bind(user.id).run().catch(() => {});
  setCookie(c, COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'Lax', secure: c.env.APP_URL.startsWith('https'), maxAge: SESSION_DAYS * 86400 });
  return user;
}

export async function logout(c: Context<{ Bindings: Env; Variables: Vars }>) {
  const sid = getCookie(c, COOKIE);
  if (sid) { await logEvent(c.env.DB, 'logout', { user: c.get('user')?.id ?? null }); await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sid).run(); }
  deleteCookie(c, COOKIE, { path: '/' });
}

// ---------- log in by text: a one-time link texted to the phone (24h). Stored in otp_codes as phone='link:<token>', code=<phone> ----------
export async function loginLink(env: Env, phone: string, next?: string): Promise<string> {
  const t = (crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')).slice(0, 32);
  await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind('link:' + t, next && next.startsWith('/') && !next.startsWith('//') ? phone + '|' + next : phone, now() + 24 * 3600000).run();
  return `${env.APP_URL}/in/${t}`;
}
export async function useLoginLink(c: Context<{ Bindings: Env; Variables: Vars }>, t: string): Promise<User | null> {
  if (!/^[a-f0-9]{32}$/.test(t)) return null;
  const row = await c.env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind('link:' + t).first<{ code: string; expires_at: number }>();
  await c.env.DB.prepare('DELETE FROM otp_codes WHERE phone = ?').bind('link:' + t).run(); /* one use */
  if (!row || row.expires_at < now()) return null;
  const [ph, nx] = row.code.split('|');
  const user = await ensureUser(c.env.DB, ph); if (nx) (user as any)._next = nx;
  const sid = id('s');
  deleteCookie(c, AS_COOKIE, { path: '/' }); /* a real login ends any "log in as" */
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').bind(sid, user.id, now() + SESSION_DAYS * 86400000).run();
  await logEvent(c.env.DB, 'login', { user: user.id, data: { via: 'link', ua: (c.req.header('user-agent') || '').slice(0, 160) } });
  if (/Android/i.test(c.req.header('user-agent') || '')) await c.env.DB.prepare('UPDATE users SET android = 1 WHERE id = ?').bind(user.id).run().catch(() => {});
  setCookie(c, COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'Lax', secure: c.env.APP_URL.startsWith('https'), maxAge: SESSION_DAYS * 86400 });
  return user;
}

// ---------- QR login on a computer: the QR text carries a pair code; when that text arrives the computer's page logs in by itself (no link to tap) ----------
// otp_codes row: phone='pair:<CODE>', code='' while waiting, code=<phone> once the text arrives; 10 minutes; the computer holds the code in an httpOnly cookie
const PAIR = 'lendo_pair', PAIR_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export async function newPair(c: Context<{ Bindings: Env; Variables: Vars }>, next: string): Promise<string> {
  const b = crypto.getRandomValues(new Uint8Array(6)); const code = Array.from(b, x => PAIR_ABC[x % PAIR_ABC.length]).join('');
  await c.env.DB.prepare('INSERT OR REPLACE INTO otp_codes (phone, code, expires_at, attempts) VALUES (?,?,?,0)').bind('pair:' + code, '?' + (next && next.startsWith('/') && !next.startsWith('//') ? next : '/'), now() + 10 * 60000).run(); /* '?' + where they were, until a text approves it */
  setCookie(c, PAIR, code + '|' + next, { path: '/', httpOnly: true, sameSite: 'Lax', secure: c.env.APP_URL.startsWith('https'), maxAge: 600 });
  return code;
}
/** the login page was opened again (iPhones often reload the tab on the way back from Messages; Scott's 12/16 tester got lost there): keep the code this browser already has
 *  while it is still waiting and has 2+ minutes left, so a text sent before the reload still logs this page in. Otherwise a fresh one */
export async function keepPair(c: Context<{ Bindings: Env; Variables: Vars }>, next: string): Promise<string> {
  const [code, nx] = (getCookie(c, PAIR) || '').split('|');
  if (/^[A-Z0-9]{6}$/.test(code || '') && nx === next) {
    const row = await c.env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind('pair:' + code).first<{ code: string; expires_at: number }>().catch(() => null);
    if (row && row.code.startsWith('?') && row.expires_at > now() + 120000) return code;
  }
  return newPair(c, next);
}
/** a text "… log me in · CODE" arrived from this phone: mark the computer's code as approved. true if a waiting code matched */
export async function approvePair(env: Env, code: string, phone: string): Promise<boolean> {
  const k = 'pair:' + code.toUpperCase();
  const row = await env.DB.prepare('SELECT code FROM otp_codes WHERE phone = ? AND expires_at > ?').bind(k, now()).first<{ code: string }>();
  if (!row || !(row.code === '' || row.code.startsWith('?'))) return false;
  const r = await env.DB.prepare('UPDATE otp_codes SET code = ? WHERE phone = ? AND code = ?').bind(phone + '|' + (row.code.slice(1) || '/'), k, row.code).run();
  return !!r.meta?.changes;
}
/** where the person was when they tapped Text to log in (even if the code ran out), so the texted link lands there */
export async function pairNext(env: Env, code: string): Promise<string | undefined> {
  const row = await env.DB.prepare('SELECT code FROM otp_codes WHERE phone = ?').bind('pair:' + code.toUpperCase()).first<{ code: string }>();
  const nx = row?.code.startsWith('?') ? row.code.slice(1) : row?.code.split('|')[1];
  return nx && nx.startsWith('/') && !nx.startsWith('//') && nx !== '/' ? nx : undefined;
}
/** the computer asks: has my code been texted in? if so, log it in */
export async function claimPair(c: Context<{ Bindings: Env; Variables: Vars }>): Promise<{ user: User; next: string } | null> {
  const ck = getCookie(c, PAIR) || ''; const [code, next] = ck.split('|');
  if (!/^[A-Z0-9]{6}$/.test(code || '')) return null;
  const row = await c.env.DB.prepare('SELECT code, expires_at FROM otp_codes WHERE phone = ?').bind('pair:' + code).first<{ code: string; expires_at: number }>();
  if (!row || row.expires_at < now() || !row.code || row.code.startsWith('?')) return null;
  await c.env.DB.prepare('DELETE FROM otp_codes WHERE phone = ?').bind('pair:' + code).run(); /* one use */
  deleteCookie(c, PAIR, { path: '/' });
  const user = await ensureUser(c.env.DB, row.code.split('|')[0]);
  const sid = id('s');
  deleteCookie(c, AS_COOKIE, { path: '/' }); /* a real login ends any "log in as" */
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').bind(sid, user.id, now() + SESSION_DAYS * 86400000).run();
  await logEvent(c.env.DB, 'login', { user: user.id, data: { via: 'qr pair', ua: (c.req.header('user-agent') || '').slice(0, 160) } });
  setCookie(c, COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'Lax', secure: c.env.APP_URL.startsWith('https'), maxAge: SESSION_DAYS * 86400 });
  return { user, next: next && next.startsWith('/') && !next.startsWith('//') ? next : '/' };
}
