import { pauseUntexted } from './lib/db';
import { iconsDone, makeWantedIcon, auditIcons } from './lib/wanted-icons';
import { getCookie, setCookie } from 'hono/cookie';
import { logEvent } from './lib/log';
import { logErr } from './lib/log';
import { runJobs } from './lib/jobs';
import { expireExtensions } from './lib/extend';
import { weeklyOwnerText } from './lib/weekly';
import { nudgePromises } from './lib/rentals';
import { handoffTick, returnTick } from './lib/handoff';
import { pretty } from './routes/pretty';
import { backfillUrls } from './lib/urls';
import { selfMigrate } from './lib/migrate';
import { escalateHolds } from './lib/escalate';
import { morningBundle } from './lib/alerts';
import { backfillAvatars, auditAvatars, rekeyAvatars } from './lib/avatar';
import { fixDemoLand } from './lib/demo-land';
import { hoodAt } from './lib/hoods';
import { WANTED_ALL } from './lib/places';
import { Hono } from 'hono';
import type { Env, Vars } from './lib/env';
import { loadUser } from './lib/auth';
import { auth } from './routes/auth';
import { browse } from './routes/browse';
import { listings } from './routes/listings';
import { rentals } from './routes/rentals';
import { webhooks } from './routes/webhooks';
import { api } from './routes/api';
import { meetup } from './routes/meetup';
import { admin } from './routes/admin';
import { expireHolds , chaseHolds, depositsDue } from './lib/rentals';
import { claimsTick } from './lib/claims';
import { valueDue } from './lib/value';
import { shortDue, careDue } from './lib/shortname';
import { claims } from './routes/claims';
import { flyer } from './routes/flyer';
import { Layout } from './pages/layout';

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.use('*', async (c, next) => {
  const host = new URL(c.req.url).host;
  const canon = new URL(c.env.APP_URL).host;
  if (c.req.method === 'GET' && host !== canon && (host === 'www.' + canon || host.endsWith('.workers.dev')) && !/^\/(webhooks|api|p|dev)\//.test(c.req.path) && !c.req.header('x-lendo-preview')) { // header: headless checks from the build sandbox
    return c.redirect(c.env.APP_URL + c.req.path + (c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''), 301);
  }
  await next();
  /* every deploy gets fresh JS/CSS: /x.js → /x.js?v=<deploy id> in HTML pages */
  const v = c.env.CF_VERSION_METADATA?.id?.slice(0, 8);
  if (v && c.res.status === 200 && (c.res.headers.get('content-type') || '').includes('text/html')) {
    const html = (await c.res.text()).replace(/(src|href)="\/([\w.-]+\.(?:js|css))"/g, `$1="/$2?v=${v}"`);
    const h = new Headers(c.res.headers); h.delete('content-length');
    c.res = new Response(html, { status: c.res.status, headers: h });
  }
  c.header('x-frame-options', 'DENY');
  c.header('referrer-policy', 'strict-origin-when-cross-origin');
});
app.route('/', webhooks);   // raw-body routes first, no session needed
app.route('/', api);
app.use('*', loadUser);
// page views → events ('view.item' for item pages, 'view' otherwise). Real browsers only, HTML pages only, not admin. Anonymous visitors get a random lendo_v cookie so uniques can be counted
app.use('*', async (c, next) => {
  await next();
  if (c.req.method !== 'GET' || c.res.status !== 200 || !(c.res.headers.get('content-type') || '').includes('text/html')) return;
  const path = c.req.path, ua = c.req.header('user-agent') || '';
  if (/^\/(admin|api|p|dev|webhooks)(\/|$)/.test(path) || /bot|crawl|spider|slurp|preview|headless|facebookexternalhit|curl|wget/i.test(ua) || c.req.header('x-lendo-preview')) return;
  let vid = getCookie(c, 'lendo_v');
  if (!vid) { vid = crypto.randomUUID().slice(0, 12); setCookie(c, 'lendo_v', vid, { path: '/', maxAge: 60 * 60 * 24 * 400, sameSite: 'Lax', secure: true }); }
  const ref = c.req.header('referer'); let refHost: string | null = null; try { refHost = ref ? new URL(ref).host : null; } catch { /* bad referer */ }
  const qs = new URL(c.req.url).searchParams, utm = qs.get('utm_source') || qs.get('ref') || null;
  const lid = (c as any).get('viewListing') as string | undefined, item = lid ? [path, lid] : null;
  c.executionCtx.waitUntil(logEvent(c.env.DB, item ? 'view.item' : 'view', { user: c.get('user')?.id ?? null, listing: item ? item[1] : null, data: { path, v: vid, ref: refHost && refHost !== new URL(c.env.APP_URL).host ? refHost : null, utm } }));
});
app.route('/', auth);
app.route('/', browse);
app.route('/', listings);
app.route('/', rentals);
app.route('/', claims);
app.route('/', flyer);
app.route('/', meetup);
app.route('/', admin);
app.route('/', pretty);   // readable URLs last: lendo.co/heif, /nyc/tribeca/ladder

app.notFound((c) => c.html(<Layout title="Not found" user={c.get('user') ?? null}><div style="padding:24px 16px"><b>Nothing here.</b> <a href="/">Back to the map</a>.</div></Layout>, 404));
app.onError(async (err, c) => { await logErr(c.env.DB, 'route ' + c.req.method + ' ' + c.req.path, err, { user: (c.get('user') as any)?.id ?? null }); if (c.req.path.startsWith('/api/')) return c.json({ error: String(err?.message || err) }, 500); return c.html(<Layout title="Error" user={null}><div style="padding:24px 16px"><b>Something broke.</b> It's logged. <a href="/">Back to the map</a>.</div></Layout>, 500); });

export default {
  fetch: app.fetch,
  async scheduled(_ev: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    try { const m = await selfMigrate(env); if (m.length) console.log('self-migrated', m); } catch (e) { console.warn('self-migrate', e); }
    try { await runJobs(env, ctx); } catch (e) { console.warn('jobs', e); }
    try { await backfillUrls(env, 150); } catch (e) { console.warn('urls', e); }
    try { await nudgePromises(env); } catch (e) { console.warn('promise nudge', e); }
    try { await expireExtensions(env); } catch (e) { console.warn('ext expire', e); }
    try { const p = await pauseUntexted(env); if (p) console.log(`paused ${p} listings: owner never texted back`); } catch (e) { console.warn('notext pause', e); }
    const n = await expireHolds(env);
    if (n) console.log(`expired ${n} held requests`);
    try { const e = await escalateHolds(env); if (e) console.log(`escalated ${e} requests by email`); } catch (e) { console.warn('escalate', e); }
    try { await returnTick(env); } catch (e) { console.warn('return check', e); }
    try { const h = await handoffTick(env); if (h) console.log(`handoff: ${h} texts`); } catch (e) { console.warn('handoff', e); }
    try { const c = await chaseHolds(env); if (c) console.log(`chase: ${c} texts`); } catch (e) { console.warn('chase', e); }
    try { const d = await depositsDue(env); if (d) console.log(`deposits: ${d}`); } catch (e) { console.warn('deposits', e); }
    try { const k = await claimsTick(env); if (k) console.log(`claims: ${k}`); } catch (e) { console.warn('claims', e); }
    try { const v = await valueDue(env); if (v) console.log(`valued ${v} items`); } catch (e) { console.warn('value', e); }
    try { await shortDue(env); } catch (e) { console.warn('short names', e); }
    try { await careDue(env); } catch (e) { console.warn('care lines', e); }
    try { const n = await rekeyAvatars(env); if (n) console.log(`rekeyed icons ${n}`); } catch (e) { console.warn('rekey icons', e); }
    // backfill custom icons for the wanted catalog, a few per tick (Flux + cutout each)
    try {
      const done = await iconsDone(env);
      const br = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'wanted_bad'`).first<{ value: string }>(); const bad = new Set<string>(br ? JSON.parse(br.value) : []);
      const todo = WANTED_ALL.filter(w => !done.has(w.key) && !bad.has(w.key)).slice(0, 3);
      { const redo = await auditIcons(env, todo.length ? 2 : 6); if (redo.length) console.log('icon audit redo', redo); }
      for (const w of todo) {
        try { await makeWantedIcon(env, w.key); }
        catch (e: any) { await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('wanted_icons_err', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(`${w.key}: ${e?.message || e}`.slice(0, 500)).run(); }
      }
    } catch (e: any) { await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('wanted_icons_err', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(`outer: ${e?.message || e}`.slice(0, 500)).run().catch(() => {}); }
    // Mondays ~10am ET: weekly owner text
    { const t = new Date(_ev.scheduledTime); if (t.getUTCDay() === 1 && t.getUTCHours() === 15 && t.getUTCMinutes() < 5) { try { const n = await weeklyOwnerText(env); if (n) console.log(`weekly texts ${n}`); } catch (e) { console.warn('weekly', e); } } }
    // ~8am ET: morning bundle of held search alerts
    { const t = new Date(_ev.scheduledTime); if (t.getUTCHours() === 13 && t.getUTCMinutes() < 5) { try { const n = await morningBundle(env); if (n) console.log(`alert bundles ${n}`); } catch (e) { console.warn('bundle', e); } } }
    // heavier jobs every 15 min only (cron runs every 5)
    if (new Date(_ev.scheduledTime).getUTCMinutes() % 15 >= 5) return;
    try { const rows = (await env.DB.prepare(`SELECT id, lat, lng FROM listings WHERE hood_id IS NULL AND lat IS NOT NULL AND demo = 0 LIMIT 200`).all<{ id: string; lat: number; lng: number }>()).results; for (const l of rows) { const h = await hoodAt(env, l.lat, l.lng); if (h) await env.DB.prepare('UPDATE listings SET hood_id = ? WHERE id = ?').bind(h.id, l.id).run(); } } catch (e) { console.warn('hood backfill', e); }
    try { const b = await auditAvatars(env, 4); if (b) console.log(`avatar audit cleared ${b}`); } catch (e) { console.warn('avatar audit', e); }
    try { const a = await backfillAvatars(env, 3); if (a) console.log(`avatars backfilled ${a}`); } catch (e) { console.warn('avatar backfill', e); }
    try { const f = await fixDemoLand(env, 150); if (f.checked) console.log(`demo land: checked ${f.checked}, moved ${f.moved}`); } catch (e) { console.warn('demo land', e); }
  },
};
