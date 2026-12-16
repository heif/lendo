import { minPriceCents } from './identify';
// One place that turns (name, price, photos, maybe GPS) into a live listing: location fallback chain, hood, emoji, icon job.
import type { Env, User } from './env';
import { logEvent } from './log';
import { userByPhone, listingById } from './db';
import { ensureValue } from './value';
import { ensureCare, ensureShort, shortGuess } from './shortname';
import { textUser } from './blooio';
import { nearestHood } from './weekly';
import { isGrade } from './grade';
import { checkListingPhoto } from './photo-check';
import { assignSlug, assignHandle, assignCode } from './urls';
import { id, now, fuzz, HOOD_FUZZ, weekDefault, shortName } from './util';
import { hoodFor, geocodePlace } from './geo';
import { emojiFor } from './emoji';
import { assignHood } from './hoods';
import { autoIcon } from './avatar';
import { matchListing } from './alerts';

export type NewListing = { name: string; priceCents: number; weekCents?: number | null; description?: string | null; lat?: number | null; lng?: number | null; photos: { bytes: ArrayBuffer; type: string }[]; grade?: string | null };

export async function createListing(env: Env, ctx: { waitUntil(p: Promise<unknown>): void }, u: User, n: NewListing): Promise<string> {
  const minP = await minPriceCents(env);
  const price = Math.round(n.priceCents) <= 0 ? 0 : Math.max(minP, Math.round(n.priceCents)); /* $0 = free lend */
  const week = weekDefault(price); // weekly is always automatic: 30% off 7 days, never set by the owner
  let lat = n.lat ?? NaN, lng = n.lng ?? NaN, hood = u.hood;
  const fromGps = !isNaN(lat) && !isNaN(lng);
  if (!fromGps) { lat = u.lat ?? NaN; lng = u.lng ?? NaN; }
  let mbId: string | null = fromGps ? null : u.mapbox_id, geoAt: number | null = fromGps ? null : u.geocoded_at;
  if (isNaN(lat) && (u.address || u.cross_streets || u.hood)) {
    const q0 = u.address || (u.cross_streets ? u.cross_streets + (u.hood ? ', ' + u.hood : '') : u.hood!);
    const g = await geocodePlace(env, q0);
    if (g) { lat = g.lat; lng = g.lng; mbId = g.mapbox_id; geoAt = g.mapbox_id ? Date.now() : null; await env.DB.prepare('UPDATE users SET lat = COALESCE(lat, ?), lng = COALESCE(lng, ?), mapbox_id = COALESCE(mapbox_id, ?), geocoded_at = COALESCE(geocoded_at, ?) WHERE id = ?').bind(g.lat, g.lng, mbId, geoAt, u.id).run(); }
  }
  if (fromGps) {
    const g = await hoodFor(lat, lng);
    const nh = nearestHood(lat, lng);
    const farFromOwner = u.lat != null && u.lng != null && Math.hypot(u.lat - lat, (u.lng - lng) * 0.76) > 0.03;
    if (g.hood) hood = g.hood; else if (nh) hood = nh.hood.name; else if (farFromOwner) hood = g.city;
    if (!u.lat) await env.DB.prepare('UPDATE users SET lat = ?, lng = ?, hood = COALESCE(hood, ?) WHERE id = ?').bind(lat, lng, g.hood, u.id).run();
  }
  const lid = id('l');
  /* the owner gave only a neighborhood (no GPS point, no cross streets, no address): the pin lands somewhere in it, not on its center */
  const hoodOnly = !fromGps && !u.cross_streets && !u.address;
  const [flat, flng] = !isNaN(lat) ? fuzz(lat, lng, hoodOnly ? HOOD_FUZZ : undefined) : [null, null];
  const desc = (n.description || '').trim().slice(0, 600) || null;
  const name = n.name.trim().slice(0, 80);
  await env.DB.prepare('INSERT INTO listings (id, owner_id, name, description, price_cents, week_cents, status, hood, lat, lng, emoji, mapbox_id, geocoded_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(lid, u.id, name, desc, price, week, 'live', hood, flat, flng, emojiFor(name, desc), mbId, geoAt, now()).run();
  await logEvent(env.DB, 'listing.created', { user: u.id, listing: lid, cents: price, data: { name, hood } });
  /* text the admin(s) about every new item (Scott, 11/25); one text per owner per 10 min so a batch of items is one text */
  try {
    const admins = (env.ADMIN_PHONES || '').split(',').map(x => x.trim()).filter(Boolean);
    if (admins.length && !admins.includes(u.phone)) {
      const recent = await env.DB.prepare(`SELECT 1 FROM events WHERE kind = 'admin.new_item' AND user_id = ? AND at > ? LIMIT 1`).bind(u.id, now() - 600000).first();
      if (!recent) {
        await logEvent(env.DB, 'admin.new_item', { user: u.id, listing: lid });
        for (const ph of admins) { const a = await userByPhone(env.DB, ph); if (a) await textUser(env, a, `New on Lendo: ${name} · ${price ? '$' + (price / 100).toFixed(price % 100 ? 2 : 0) + '/day' : 'free'} · ${shortName(u.name) || 'new member'}${hood ? ' · ' + hood : ''} ${env.APP_URL}/i/${lid}`, 'alert'); }
      }
    }
  } catch (e) { console.warn('admin new-item text', e); }
  ctx.waitUntil(welcomePosted(env, u, name, hood ?? null).catch(e => console.warn('welcome after listing', e)));
  if (isGrade(n.grade) && n.grade !== 'A') await env.DB.prepare('UPDATE listings SET grade = ? WHERE id = ?').bind(n.grade, lid).run().catch(() => {});
  if (flat != null) { try { await assignHood(env, 'listings', lid, lat, lng); if (!u.hood_id) await assignHood(env, 'users', u.id, lat, lng); } catch (e) { console.warn('hood assign', e); } }
  let pos = 0, firstKey: string | null = null;
  for (const p of n.photos.slice(0, 6)) {
    const key = `${lid}/${id()}.jpg`;
    await env.PHOTOS.put(key, p.bytes, { httpMetadata: { contentType: p.type || 'image/jpeg' } });
    await env.DB.prepare('INSERT INTO photos (id, listing_id, r2_key, pos) VALUES (?,?,?,?)').bind(id('ph'), lid, key, pos++).run();
    if (!firstKey) firstKey = key;
  }
  if (firstKey) ctx.waitUntil(autoIcon(env, lid, firstKey, name, desc));
  ctx.waitUntil((async () => { const ok = firstKey ? await checkListingPhoto(env, lid, firstKey) : true; if (ok) await matchListing(env, lid); })().catch(e => console.warn('photo check / alerts', e)));
  ctx.waitUntil((async () => { await assignSlug(env, lid, u.id, name); await assignCode(env, lid); if (!(u as any).handle) await assignHandle(env, u.id, u.name); })().catch(() => {}));
  /* AI value right after listing, in the background (Scott, 11/26) — never holds up the page; the cron retries if the AI doesn't answer */
  ctx.waitUntil((async () => { const l = await listingById(env.DB, lid); if (l) await Promise.all([ensureValue(env, l), ensureShort(env, l), ensureCare(env, l)]); })().catch(e => console.warn('value at listing', e)));
  return lid;
}

/* Someone who signed up in the middle of listing got only "✓ Got it. Now go back to Safari" (pairedReply in webhooks.ts, Scott 12/5 + 12/16).
   Their welcome comes here, once, with their first posted item. `signup.welcomed` is written first so a batch of items sends one text */
export async function welcomePosted(env: Env, u: User, name: string, hood: string | null): Promise<boolean> {
  const due = await env.DB.prepare(`SELECT 1 FROM events WHERE kind = 'signup.welcome_due' AND user_id = ? LIMIT 1`).bind(u.id).first();
  if (!due) return false;
  const done = await env.DB.prepare(`SELECT 1 FROM events WHERE kind = 'signup.welcomed' AND user_id = ? LIMIT 1`).bind(u.id).first();
  if (done) return false;
  await logEvent(env.DB, 'signup.welcomed', { user: u.id });
  await textUser(env, u, `Your ${shortGuess(name)} is live${hood ? ' in ' + hood : ''}! Welcome to Lendo`, 'login');
  return true;
}
