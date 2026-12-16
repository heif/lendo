import { heart } from '../lib/icons';
import { EMOJI_JSON } from '../lib/emoji';
import { shortOf } from '../lib/shortname';
import { pickStrip, tickerOn, cityAt } from '../lib/strips';
import { holdFor } from '../lib/value';
import { creditLeft } from '../lib/credit';
import { payoutWaiting } from '../lib/stripe';
import { guaranteeCap } from '../lib/claims';
import { Hono, type Context } from 'hono';
import { GIFT_TEXT, smsHref } from '../lib/blooio';
import { Flag } from '../lib/flags';
import { SEND_SVG, ADD_CONTACT_SVG, X_SVG } from '../lib/icons';
import { logEvent } from '../lib/log';
import { saveSearch } from '../lib/alerts';
import { localToday } from '../lib/util';
import { SOCIALS, SocialIcons, socialHandle } from '../lib/socials';
import { Avatar, PhotoField, saveUserPhoto } from '../lib/userphoto';
import { shortName } from '../lib/util';
import { Grade, GRADE_WORD, shownGrade, GradeInfo } from '../lib/grade';
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
import { raw } from 'hono/html';
import type { Env, Listing, Vars } from '../lib/env';
import { Layout } from '../pages/layout';
import { cutoutUrl } from '../lib/cutout';
import { CITIES } from '../lib/places';
import { hereOf, inNycMetro } from '../lib/places';
import { PromoCard } from '../lib/promo';
import { bonusOpen, nycLeft, NYC_CAP, counts, firstPhotos, listingById, photosFor, reputation, userById, busyDays } from '../lib/db';
import { money, fmtDay, fmtRange, dayStr, addDays, firstName, fuzz , starStr, rentFor, MIN_RENT_CENTS } from '../lib/util';
import { taxRateFor, taxLabel, creditOk } from '../lib/money';
import { geocodePlace } from '../lib/geo';
import { assignHood, loadHoods } from '../lib/hoods';
import { handleOk } from '../lib/urls';

const TICKER = ['MAKE MONEY', 'SAVE MONEY', 'SAVE SPACE', 'MEET NEIGHBORS', 'BUY LESS', 'WASTE LESS'];

export const browse = new Hono<{ Bindings: Env; Variables: Vars }>();

const LEAFLET_CSS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
const LEAFLET_JS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
const MAPBOX_VER = 'v3.8.0';
const MAPBOX_CSS = `https://api.mapbox.com/mapbox-gl-js/${MAPBOX_VER}/mapbox-gl.css`;
const MAPBOX_JS = `https://api.mapbox.com/mapbox-gl-js/${MAPBOX_VER}/mapbox-gl.js`;

// Static map for the item page (Mapbox Static Images API). Returns null without a public token.
export function staticMapUrl(env: Env, lat: number, lng: number, w = 600, h = 220, markerImg?: string | null): string | null {
  if (!env.MAPBOX_PUBLIC_TOKEN) return null;
  const style = (env.MAPBOX_STYLE_URL || 'mapbox://styles/mapbox/light-v11').replace('mapbox://styles/', '');
  const marker = markerImg ? `url-${encodeURIComponent(markerImg)}` : 'pin-l+FF4F00';
  return `https://api.mapbox.com/styles/v1/${style}/static/${marker}(${lng.toFixed(5)},${lat.toFixed(5)})/${lng.toFixed(5)},${lat.toFixed(5)},14.2,0/${w}x${h}@2x?access_token=${encodeURIComponent(env.MAPBOX_PUBLIC_TOKEN)}&logo=true&attribution=true`;
}

// ---------- Map (home) ----------
export const homePage = async (c: Ctx, opt: { center?: number[]; zoom?: number; q?: string; title?: string } = {}) => {
  const u = c.get('user');
  const bonus = await bonusOpen(c.env.DB, u, hereOf(c, u));
  const k = await counts(c.env.DB, u?.hood ?? null);
  let center = u?.lat && u?.lng ? [u.lng, u.lat] : [-73.997, 40.7465]; // [lng, lat]; Chelsea default
  const cq = (c.req.query('c') || '').split(',').map(parseFloat); // ?c=lng,lat deep link (shares, debugging)
  if (cq.length === 2 && cq.every(n => !isNaN(n)) && Math.abs(cq[1]) <= 90) center = cq;
  if (opt.center) center = opt.center;
  const badge = u?.unread || 0;
  // Visitors outside a live city (by Cloudflare geo) start in NYC, the most active city, with a nudge to switch.
  const cf: any = (c.req.raw as any).cf || {};
  const vLat = parseFloat(cf.latitude), vLng = parseFloat(cf.longitude);
  /* metro, not city limits: phone carriers often geolocate Manhattan to Long Island / NJ (~0.5° pad ≈ 50 km) */
  const inLive = !isNaN(vLat) && !isNaN(vLng) && CITIES.some(ct => ct.id === 'nyc' && vLng >= ct.bbox[0] - 0.6 && vLng <= ct.bbox[2] + 0.6 && vLat >= ct.bbox[1] - 0.45 && vLat <= ct.bbox[3] + 0.45);
  const away = !u && !isNaN(vLat) && !inLive;
  const mapbox = !!c.env.MAPBOX_PUBLIC_TOKEN;
  /* "Add Lendo to contacts" card (Scott, 12/16): iPhones turn off links in texts from numbers that aren't saved contacts, so a signed-in iPhone sees this until they tap it or ✕ (cookie lc, 1 year).
     Not on a first look around: only once they have a rental (either side) or a posted item, when texts with links start to matter */
  const addOk = !!u && !!c.env.LENDO_NUMBER && /iPhone/.test(c.req.header('user-agent') || '') && !/(?:^|;\s*)lc=1/.test(c.req.header('cookie') || '');
  const addCard = addOk && (!!u!.has_rentals || !!(await c.env.DB.prepare(`SELECT 1 FROM listings WHERE owner_id = ? AND status != 'removed' LIMIT 1`).bind(u!.id).first().catch(() => null)));
  const [strip, showTicker] = await Promise.all([pickStrip(c.env, u, { city: cityAt(center[0], center[1]), ua: c.req.header('user-agent') || '', cookie: c.req.header('cookie') || '' }), tickerOn(c.env)]);
  const cfg = JSON.stringify({ emo: EMOJI_JSON, user: !!u, num: (c.env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10), ipLoc: !isNaN(vLat) && !isNaN(vLng) ? [vLng, vLat] : null, away, visitorCity: away ? (cf.city || '') : '', wantedPromo: c.env.WANTED_PROMO === 'true', token: c.env.MAPBOX_PUBLIC_TOKEN || '', style: c.env.MAPBOX_STYLE_URL || 'mapbox://styles/mapbox/light-v11', center, zoom: opt.zoom || (() => { const z = parseFloat(c.req.query('z') || ''); return z >= 3 && z <= 18 ? z : 14.5; })(), q: opt.q || "", pinned: !!opt.center, hasHome: !!(u?.lat) || cq.length === 2 && cq.every(n => !isNaN(n)) });
  return c.html(
    <Layout title={u?.hood || 'Near you'} user={u} back={null} badge={badge} htmlClass="mappage"
      top={<>{strip ? (strip.style === 'ticker'
        ? <a class="ticker strip-tk" href={'/s/' + strip.id} aria-label={strip.msg}><div class="tk" aria-hidden="true">{[0, 1].map(() => <><span><em>NEW</em> {strip.msg}<i>•</i></span>{TICKER.map(t => <span>{t}<i>•</i></span>)}</>)}</div></a>
        : <div class={'strip strip-' + strip.style} id={'strip-' + strip.id}><a href={strip.link ? '/s/' + strip.id : undefined}>{strip.msg}</a><button type="button" aria-label="Hide" onclick={`document.cookie='sx_${strip.id}=1;path=/;max-age=604800';this.parentNode.remove()`}>✕</button></div>) : null}
        {showTicker && strip?.style !== 'ticker' ? <a class="ticker" href="/how" aria-label="How it works"><div class="tk" aria-hidden="true">{[0, 1].map(() => TICKER.map(t => <span>{t}<i>•</i></span>))}</div></a> : null}</>}
      headerCenter={
        <div class="scope" role="group" aria-label="Where you're looking">
          <button class="scope-hood crumb" id="scHood" type="button" aria-label="Pick a neighborhood or city"><b id="scHoodN">{u?.hood || 'Near you'}</b><span class="cr-city" id="scCityS"></span><span class="cr-n" id="scHoodC">{k.hood || '…'}</span><svg width="12" height="8" viewBox="0 0 12 8" aria-hidden="true"><path d="M1 1.5L6 6.5L11 1.5" fill="none" stroke="#1E3A2B" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
          <button class="scope-city" id="scCity" type="button" hidden><b>NYC</b><small id="scCityC">…</small></button>
          <button class="scope-globe" id="scGlobe" type="button" aria-label="Pick a city" hidden><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6F6A60" stroke-width="2"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18" /></svg></button>
        </div>
      }
      head={mapbox ? <><link rel="preconnect" href="https://api.mapbox.com" crossorigin="" /><link rel="preconnect" href="https://events.mapbox.com" crossorigin="" /><link rel="stylesheet" href={MAPBOX_CSS} />{/* deferred: the page (header, search, ticker) paints before the big map library downloads; the map scripts below are deferred too so they still run in order after it */}<script src={MAPBOX_JS} defer></script></> : <><link rel="stylesheet" href={LEAFLET_CSS} /><script src={LEAFLET_JS}></script></>}>
      {addCard ? <div class="addc" id="addc">
        <button type="button" class="addc-x" aria-label="Hide" onclick="lendoAddc()">{raw(X_SVG)}</button>
        <div class="addc-row"><span class="addc-ic">{raw(ADD_CONTACT_SVG)}</span><div class="addc-t"><b>Add Lendo to contacts</b><span>So you never miss a rental text</span></div></div>
        <a class="btn pri full" href="/lendo.vcf" onclick="setTimeout(lendoAddc,600)">Add Lendo</a>
        {raw(`<script>function lendoAddc(){document.cookie='lc=1;path=/;max-age=31536000;samesite=lax';var e=document.getElementById('addc');if(e)e.remove();try{window.dispatchEvent(new Event('resize'))}catch(_){}}</script>`)}
      </div> : null}
      <div class="mapwrap">
        <div id="map" role="application" aria-label="Map of things to rent"></div>
        <div class="mapctl">
          <button class="btn sm listtoggle" id="toggle" type="button" aria-label="Map or grid of items"><svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="2" fill="#1E3A2B" /><rect x="13" y="3" width="8" height="8" rx="2" fill="#1E3A2B" /><rect x="3" y="13" width="8" height="8" rx="2" fill="#1E3A2B" /><rect x="13" y="13" width="8" height="8" rx="2" fill="#1E3A2B" /></svg></button>
          <span class="qwrap"><input id="q" type="search" placeholder="Rent a…" aria-label="Search" autocomplete="off" /><button type="button" class="qclr" id="qClr" aria-label="Clear search" hidden>×</button></span>
          <div class="alertchip" id="alertChip" hidden></div>
          <a class="rent-out" href="/list">{bonus ? <span class="ro-bonus" aria-label="$10 bonus">$10 BONUS</span> : null}<span class="ro-l">RENT OUT YOUR STUFF</span><span class="ro-s">RENT YOURS OUT</span><i class="ro-c ro-c1" aria-hidden="true">$</i><i class="ro-c ro-c2" aria-hidden="true">$</i><i class="ro-c ro-c3" aria-hidden="true">$</i><i class="ro-w" aria-hidden="true"><b></b><b></b><b></b></i></a>
        </div>
        <div class="kpi" id="kpi" hidden><b id="kpiN">{k.global}</b><span id="kpiL">things to rent</span></div>
        <button type="button" class="locbtn" id="locate" aria-label="Go to my location"><svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3.6" fill="#1A73E8" /><circle cx="12" cy="12" r="7.2" fill="none" stroke="#1E3A2B" stroke-width="2" /><path d="M12 1.8v3.4M12 18.8v3.4M1.8 12h3.4M18.8 12h3.4" stroke="#1E3A2B" stroke-width="2" stroke-linecap="round" /></svg></button>
        <div class="wsheet" id="wsheet" role="dialog" aria-label="Wanted item" hidden>
          <button class="pcard-x" id="wsClose" aria-label="Close"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 2L10 10M10 2L2 10" stroke="#fff" stroke-width="2.2" stroke-linecap="round" /></svg></button>
          <div class="wsheet-head">WANTED<small>to rent</small></div>
          <div class="wsheet-em" id="wsEm"></div>
          <div class="wsheet-name" id="wsName"></div>
          <a class="wsheet-go" id="wsGo" href="/list">List yours →</a>
        </div>
        <div class="places-dim" id="plDim" hidden></div>
        <div class="places" id="places" role="dialog" aria-label="Neighborhoods and cities" hidden>
          <div class="places-h"><b id="plTitle" hidden>Neighborhoods</b><div class="places-cities" id="plCities"></div><button type="button" class="places-x" id="plClose" aria-label="Close">×</button></div>
          <div class="places-seg" id="plSeg"><button type="button" data-s="az" class="on">A–Z</button><button type="button" data-s="rank">🏆 Most things</button><button type="button" data-s="own">Top owners</button></div>
          <div class="places-hoods" id="plHoods"></div>
        </div>
        <div class="pcard" id="sheet" role="dialog" aria-label="Selected item">
          <button class="pcard-x" id="shClose" aria-label="Close"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 2L10 10M10 2L2 10" stroke="#fff" stroke-width="2.2" stroke-linecap="round" /></svg></button>
          <a class="pcard-body" id="shLink" href="#">
            <span class="pcard-img"><img id="shImg" alt="" /><span class="pcard-price" id="shPr"></span></span>
            <span class="pcard-txt">
              <span class="pcard-name" id="shNm"></span>
              <span class="pcard-owner" id="shOwner"></span>
              <span class="pcard-where" id="shSub"><svg width="10" height="12" viewBox="0 0 24 26" aria-hidden="true"><path d="M12 25C12 25 3 16 3 10A9 9 0 0 1 21 10C21 16 12 25 12 25Z" fill="#1E3A2B" /><circle cx="12" cy="10" r="3.4" fill="#F5F3EE" /></svg><span id="shWhere"></span></span>
            </span>
          </a>
          {/* owner in the middle, their other things circling (like the profile page) */}
          <a class="pcard-rent" id="shRent" href="#" aria-label="Rent it"><img src="/rent-it.webp" alt="Rent it" width="150" height="70" /></a>
          {!u ? <form class="promo incard" data-promo autocomplete="on" aria-label="Get $5 off this rental" hidden>
            <label class="sr">Phone number</label>
            <input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="Phone #" maxlength={14} />
            <button type="submit" disabled>$5 OFF</button>
            {c.env.LENDO_NUMBER ? <a class="giftbtn" href={smsHref(c.env, GIFT_TEXT)}><span class="gb-ic" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24"><rect x="3" y="9" width="18" height="12" rx="2" fill="none" stroke="#fff" stroke-width="2.2" /><path d="M2 9h20M12 9v12M12 9c-2-4-6-5-6-2s4 2 6 2c2 0 6 1 6-2s-4-2-6 2" fill="none" stroke="#fff" stroke-width="2.2" stroke-linejoin="round" /></svg></span><span class="gb-tx"><b>$5 off</b><small>$15/day item</small></span></a> : null}
          </form> : null}
        </div>
        <div id="grid" class="aisles" style="display:none"></div>
      </div>
      {raw(`<script>window.LENDO_MAP=${cfg};</script>`)}
      {mapbox ? <><script src="/pinball.js" defer></script><script src="/map-style.js" defer></script><script src="/map.js" defer></script></> : <script src="/map-leaflet.js"></script>}
    </Layout>
  );
};
browse.get('/', (c) => homePage(c));
/* strip taps: logged, then on to the strip's link */
browse.get('/s/:id', async (c) => {
  const s = await c.env.DB.prepare('SELECT id, link FROM strips WHERE id = ?').bind(c.req.param('id')).first<{ id: string; link: string | null }>().catch(() => null);
  if (s) await logEvent(c.env.DB, 'strip.tap', { user: c.get('user')?.id, data: { strip: s.id } }).catch(() => {});
  const to = s?.link || '/';
  return c.redirect(/^(https?:\/\/|\/)/.test(to) ? to : '/');
});

/* owner photo with their things hugging it, slowly circling (item card, item page) */
const OwnerOrbit = (p: { name: string | null; photo?: string | null; items: { src: string; cut: boolean }[] }) => {
  const orb = p.items.slice(0, 6), R = 27;
  return <span class={orb.length ? 'oorb' : 'oorb solo'}>
    <span class="oorb-av"><Avatar name={p.name} photo={p.photo} size={50} /></span>
    <span class="oorb-ring">{orb.map((x, i) => { const a = (-90 + i * (360 / Math.max(orb.length, 5))) * Math.PI / 180;
      return <span class="oorb-sat" style={`left:${(42 + Math.cos(a) * R - 13).toFixed(1)}px;top:${(42 + Math.sin(a) * R - 13).toFixed(1)}px`}><span><img src={x.src} alt="" class={x.cut ? '' : 'ph'} /></span></span>; })}</span>
  </span>;
};

// ---------- Item ----------
export const itemPage = async (c: Ctx, lid: string, pretty = false) => {
  (c as any).set('viewListing', lid); /* page-view log: this is an item page */
  const u = c.get('user');
  const it = await listingById(c.env.DB, lid);
  if (!it || it.status === 'removed' || (it.status === 'review' && u?.id !== it.owner_id)) return c.notFound();
  const owner = (await userById(c.env.DB, it.owner_id))!;
  const photos = await photosFor(c.env.DB, it.id);
  const rep = await reputation(c.env.DB, owner.id);
  const today = localToday(it.lng);
  const to = addDays(today, 13);
  const busy = await busyDays(c.env.DB, it.id, today, to);
  const credit = await creditLeft(c.env, u);
  const creditHere = credit && creditOk(it.price_cents) ? credit : 0; /* only off items $15/day+ */
  const creditBadge = u?.id !== it.owner_id && creditOk(it.price_cents) && it.status === 'live' && !it.demo ? (u ? creditHere : 500) : 0; /* logged out: the gift is $5 */
  const days = Array.from({ length: 14 }, (_, i) => addDays(today, i));
  const isOwner = u?.id === it.owner_id;
  const others = (await c.env.DB.prepare(`SELECT * FROM listings WHERE owner_id = ? AND id != ? AND status = 'live' ORDER BY created_at DESC LIMIT 6`).bind(it.owner_id, it.id).all<Listing>()).results;
  const oph = await firstPhotos(c.env.DB, others.filter(o => !o.avatar_key).map(o => o.id));
  const review = await c.env.DB.prepare(`SELECT r.renter_review rv, u.name nm FROM rentals r JOIN users u ON u.id = r.renter_id WHERE r.owner_id = ? AND r.renter_review IS NOT NULL ORDER BY r.updated_at DESC LIMIT 1`).bind(owner.id).first<{ rv: string; nm: string }>();
  const saved = u ? !!(await c.env.DB.prepare('SELECT 1 FROM saved WHERE user_id = ? AND listing_id = ?').bind(u.id, it.id).first()) : false;
  /* viewer already renting this: a smart link to their rental */
  const mine = u && !isOwner ? await c.env.DB.prepare(`SELECT id, status, start_day, end_day FROM rentals WHERE listing_id = ? AND renter_id = ? AND status IN ('held','confirmed','picked_up','returned') ORDER BY created_at DESC LIMIT 1`).bind(it.id, u.id).first<{ id: string; status: string; start_day: string; end_day: string }>().catch(() => null) : null;
  const gr = await shownGrade(c.env, it.id, it.grade);
  const hold = await holdFor(c.env, it);
  const ir = await c.env.DB.prepare('SELECT COUNT(*) n, SUM(item_rating >= 3) up FROM rentals WHERE listing_id = ? AND item_rating IS NOT NULL').bind(it.id).first<{ n: number; up: number }>().catch(() => null);
  c.header('cache-control', 'private, max-age=60'); c.header('vary', 'cookie'); /* map pins prefetch this page; a tap within a minute opens it from cache */
  return c.html(
    <Layout title={it.name} htmlClass={creditOk(it.price_cents) ? '' : 'nogift'} og={{ title: `${it.name} · ${money(it.price_cents)}/day on Lendo`, desc: `From ${shortName(owner.name || '') || 'a neighbor'}${it.hood ? ' in ' + it.hood : ''} · rent it on Lendo`, image: photos[0] ? `https://lendo.co/p/${photos[0].r2_key}` : undefined }} headerCenter={<span />} user={u} flash={c.req.query('canceled') ? 'Checkout canceled — nothing was charged.' : null}>
      <div class={photos.length > 1 ? 'hero gal' : 'hero'}>
        {it.stock_photo ? <span class="stocktag">Stock photo</span> : null}
        {photos[0] ? <img id="heroImg" data-trim="1" src={cutoutUrl(c.env, photos[0].r2_key)} alt={it.name}  /> : it.avatar_key ? <img id="heroImg" class="trimme" crossorigin="anonymous" src={'/p/' + it.avatar_key} alt={it.name} /> : <div class="hint">no photo yet</div>}
        
        {photos.length > 1 ? <>
          <button type="button" class="gal-nav prev" id="galPrev" aria-label="Previous photo"><svg width="12" height="18" viewBox="0 0 12 18"><path d="M9 2L3 9l6 7" fill="none" stroke="#1E3A2B" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
          <button type="button" class="gal-nav next" id="galNext" aria-label="Next photo"><svg width="12" height="18" viewBox="0 0 12 18"><path d="M3 2l6 7-6 7" fill="none" stroke="#1E3A2B" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
          <div class="gal-dots" id="galDots">{photos.map((_, i) => <i class={i ? '' : 'on'} />)}</div>
          {raw(`<script>(function(){var S=${JSON.stringify(photos.map(p => ({ c: cutoutUrl(c.env, p.r2_key), o: cutoutUrl(c.env, p.r2_key) })))},i=0,im=document.getElementById('heroImg'),d=document.getElementById('galDots').children;
S.forEach(function(p){var x=new Image();x.src=p.c;});
function go(n){i=(n+S.length)%S.length;im.onerror=function(){this.onerror=null;this.src=S[i].o;};im.src=S[i].c;for(var k=0;k<d.length;k++)d[k].className=k===i?'on':'';}
document.getElementById('galPrev').onclick=function(){go(i-1)};document.getElementById('galNext').onclick=function(){go(i+1)};
var h=im.closest('.hero'),x0=null,y0=0;h.addEventListener('touchstart',function(e){x0=e.touches[0].clientX;y0=e.touches[0].clientY},{passive:true});
h.addEventListener('touchend',function(e){if(x0===null)return;var dx=e.changedTouches[0].clientX-x0,dy=e.changedTouches[0].clientY-y0;if(Math.abs(dx)>40&&Math.abs(dx)>Math.abs(dy))go(i+(dx<0?1:-1));x0=null},{passive:true});})();</script>`)}
        </> : null}
        <div class="pr"><b class="price">{money(it.price_cents)}</b><span style="font-size:15px">/day</span>
          {creditBadge ? <i class="pr-off">−{money(creditBadge)} first rental</i> : null}
        </div>
        {it.price_cents > 0 && it.price_cents < MIN_RENT_CENTS ? <div class="prmin">{money(MIN_RENT_CENTS)} min charge</div> : null}
      </div>
      {mine ? <a class="myrent" href={'/r/' + mine.id}><b>{({ held: 'You asked to rent this', confirmed: 'You’re renting this', picked_up: 'You have this now', returned: 'You rented this' } as Record<string, string>)[mine.status]}</b><span>{fmtRange(mine.start_day, mine.end_day)} · {mine.status === 'held' ? 'waiting for YES' : mine.status === 'returned' ? 'rate it' : 'open rental'}</span><i dangerouslySetInnerHTML={{ __html: '<svg width="12" height="18" viewBox="0 0 12 18"><path d="M3 2l6 7-6 7" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' }} /></a> : null}
      {(() => {
        /* the item page as five rows (Scott, 11/25): What · Who · When · Where · How much. Each row opens; When is open by default */
        const first = (owner.name || 'Neighbor').split(' ')[0];
        const nm = it.name.charAt(0).toUpperCase() + it.name.slice(1);
        const spots: string[] = (() => { try { return owner.pickup_spots ? JSON.parse(owner.pickup_spots) : []; } catch { return []; } })();
        const away = owner.lat != null && owner.lng != null && it.lat != null && it.lng != null && Math.hypot(owner.lat - it.lat, (owner.lng - it.lng) * 0.76) > 0.03;
        const spot = away ? `Near ${it.hood || 'the item'}` : spots[0] || owner.cross_streets || `${first}’s block`;
        const line = away ? 'exact spot by text' : [spots[0] && owner.cross_streets ? owner.cross_streets : '', it.hood || owner.hood].filter(Boolean).join(' · ') || 'near you';
        const dow = new Date(today + 'T12:00:00Z').getUTCDay();
        const shown = dow >= 5 ? 13 - dow : 6 - dow; /* this week; Fri/Sat show next week too */
        const rate = rep.as_owner_avg ? '★ ' + Number(rep.as_owner_avg).toFixed(1) : '';
        const chev = <i class="ir-chev" aria-hidden="true" />;
        const wk = !!(it.week_cents && it.week_cents < it.price_cents * 7);
        return (
      <section class="sec irows" style="padding:8px 14px 10px">
        {it.status === 'paused' && it.paused_why === 'notext' && isOwner ? <a class="pill" style="background:var(--orange);color:#fff;text-decoration:none;white-space:nowrap;margin:0 0 8px;display:inline-block" href={smsHref(c.env, 'OK')}>Paused · text OK to Lendo</a> : it.status === 'paused' ? <span class="pill" style="margin:0 0 8px;display:inline-block">paused</span> : it.status === 'review' ? <span class="pill" style="margin:0 0 8px;display:inline-block">Posted · checking the photo</span> : null}
        {/* What (Scott, 11/30): opens only when there's more than the one line (full name, description, issues, ratings); else Ask sits under the line */}
        {(() => { const ask = <div class={'askrow' + (isOwner ? ' own-off' : '')}>{isOwner ? <span class="askbtn">Ask</span> : it.status === 'live' ? (it.demo || !u
              ? <a class="askbtn" href={it.demo ? '#' : '/i/' + it.id + '/ask'} onclick={it.demo ? "event.preventDefault();toast('Demo item — messaging is off')" : undefined}>Ask</a>
              : <details class="askd" ontoggle="if(this.open)this.querySelector('textarea').focus()"><summary class="askbtn">Ask</summary>
                  <form class="askf" method="post" action={'/i/' + it.id + '/ask'} onsubmit={`event.preventDefault();var f=this,b=f.querySelector('button');if(!f.body.value.trim())return;b.disabled=true;fetch(f.action,{method:'POST',body:new FormData(f),headers:{accept:'application/json'}}).then(function(r){return r.json()}).then(function(j){if(!j.rid)throw 0;var d=document.createElement('div');d.className='askok';d.innerHTML='✓ Sent to ${first.replace(/[^\p{L}\p{N} .-]/gu, '')} · <a href="/r/'+j.rid+'">Open chat</a>';f.parentNode.replaceWith(d)}).catch(function(){b.disabled=false;f.submit()})`}>
                    <textarea name="body" rows={1} maxlength={500} placeholder="What comes with it?" required oninput="this.style.height='auto';this.style.height=this.scrollHeight+'px'"></textarea>
                    <button type="submit" aria-label="Send" dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
                  </form></details>) : <span />}{/* the heart lives with What, so the bottom bar is only about renting (Scott, 11/30) */}<span class="askr">{u && !isOwner ? <form method="post" action={'/i/' + it.id + '/save'}><button class="saveh" type="submit" aria-label={saved ? 'Unsave' : 'Save'} dangerouslySetInnerHTML={{ __html: heart(!!saved) }} /></form> : null}{!isOwner && !it.demo ? <Flag kind="item" target={it.id} back={'/i/' + it.id} user={u} cls="iflag" /> : null}</span></div>;
          const more = shortOf(it) !== it.name || !!it.description || !!it.issues || !!ir?.n;
          return !more ? <div class="ir ir-flat"><small>What</small><b class="ir-v ir-vg"><span class="ir-n">{shortOf(it)}</span><span class={'ir-gl g' + gr.letter}>{gr.letter}</span></b>{ask}</div>
            : <details class="ir">
                      <summary><small>What</small><b class="ir-v ir-vg"><span class="ir-n">{shortOf(it)}</span><span class={'ir-gl g' + gr.letter}>{gr.letter}</span></b>{chev}</summary>
                      <div class="ir-x">
                        {shortOf(it) !== it.name ? <p class="ir-full">{nm}</p> : null}
                        {it.description || it.issues ? <p class="ir-p">{it.description || ''}{it.issues ? (it.description ? '\n' : '') + 'Known issues: ' + it.issues : ''}</p> : null}
                        <div class="ir-line"><GradeInfo g={gr.letter} customers={gr.customers} owner={first} cls="inrow" /><span>Condition {gr.letter} · {GRADE_WORD[gr.letter] || ''}{ir?.n ? ` · 👍 ${ir.up || 0} of ${ir.n}` : ''}</span></div>
                        {ask}
                      </div>
                    </details>; })()}
        {/* Who (Scott, 11/30): the one line says it all (name · stars · rentals · listed) and links to the profile; it only opens when there's more to say (a review) */}
        {(() => { const av = <span class="ir-av">{owner.photo_key ? <img src={'/p/' + owner.photo_key} alt="" /> : (owner.name || '?').charAt(0).toUpperCase()}</span>;
          const line = [rate, rep.rentals ? `${rep.rentals} rental${rep.rentals === 1 ? '' : 's'}` : '', rep.listed ? `${rep.listed} listed` : ''].filter(Boolean).join(' · ');
          return !review ? <a class="ir ir-link" href={'/u/' + owner.id}><small>Who</small><b class="ir-v">{av}{shortName(owner.name)} <span class="ir-m">{line ? '· ' + line : ''}</span></b><i class="ir-go" aria-hidden="true" /></a>
            : <details class="ir">
                      <summary><small>Who</small><b class="ir-v"><span class="ir-av">{owner.photo_key ? <img src={'/p/' + owner.photo_key} alt="" /> : (owner.name || '?').charAt(0).toUpperCase()}</span>{shortName(owner.name)} <span class="ir-m">{rate}</span></b>{chev}</summary>
                      <div class="ir-x">
                        <a href={'/u/' + owner.id} class="owner-row owner-tight owner-orb">
                          <OwnerOrbit name={owner.name} photo={owner.photo_key} items={others.map(o => ({ src: o.avatar_key ? '/p/' + o.avatar_key : '/c/' + oph[o.id] + '?s=200', cut: true })).filter(x => !x.src.endsWith('undefined'))} />
                          <span class="owner-txt"><b>{shortName(owner.name)}</b><small>{rep.as_owner_avg ? `${starStr(rep.as_owner_avg)} · ${rep.rentals} rentals · ` : ''}{rep.listed} listed</small></span>
                          <svg width="10" height="16" viewBox="0 0 10 16" aria-hidden="true"><path d="M2 2L8 8L2 14" fill="none" stroke="#1E3A2B" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" /></svg>
                        </a>
                        {review ? <p class="ir-p">“{review.rv}” · {shortName(review.nm)}</p> : null}
                      </div>
                    </details>; })()}
        {it.status === 'live' || isOwner ? (
        <details class="ir" open>
          <summary><small>When</small><b class="ir-v" id="whenSum">Pick days</b>{chev}</summary>
          <div class="ir-x">
          <form method="post" action={isOwner ? undefined : '/i/' + it.id + '/rent'} id="rentForm" class={isOwner ? 'own-off' : undefined} onsubmit={isOwner ? 'return false' : undefined} aria-hidden={isOwner ? 'true' : undefined}>
            <div class="days-hd wk" id="daysHd">{['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((w) => <span>{w}</span>)}<span /></div>
            <div class="days wk" id="days">
              {days.map((d, i) => {
                const b = busy.has(d);
                const dt = new Date(d + 'T12:00:00Z');
                const firstM = i === 0 || dt.getUTCDate() === 1;
                return <>
                  <button type="button" class={(b ? 'busy' : '') + (i === 0 ? ' today' : '') + (i > shown ? ' later' : '')} data-day={d} disabled={b} aria-label={fmtDay(d) + (b ? ' booked' : '')} style={`grid-column-start:${dt.getUTCDay() + 1}`}>
                    {i === 0 ? <small>TODAY</small> : firstM ? <small>{dt.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}</small> : null}<b>{dt.getUTCDate()}</b>
                  </button>
                  {i === shown ? <button type="button" class="dplus" id="daysMore" aria-label="More dates" style="grid-column-start:8">+</button> : null}
                </>;
              })}
            </div>
            <div class="same-note" id="sameNote" hidden>Different days = a separate request and charge</div>
            {wk ? <div class="quick" id="quick">
              <button type="button" class="btn" data-q="1">{money(it.price_cents)}/day</button>
              <button type="button" class="btn" data-q="7">{money(it.week_cents!)}/week</button>
              <span class="qoff">{Math.round(100 - it.week_cents! / (it.price_cents * 7) * 100)}% OFF</span>
            </div> : null}
            <div class="cal-hint" id="calHint" hidden>Tap return date</div><button type="button" class="same-offer" id="sameOffer" hidden />
            <input type="hidden" name="start" id="start" /><input type="hidden" name="end" id="end" /><input type="hidden" name="from" id="meetFromVal" />
          </form>
          </div>
        </details>) : null}
        <details class="ir">
          <summary><small>Where</small><b class="ir-v" id="meetName">{spot}</b>{chev}</summary>
          <div class="ir-x meet" id="meet">
            <span class="meet-lbl" hidden>{first.toUpperCase()}’S MEETUP SPOT</span>
            <div class="meet-line" id="meetLine">{line}</div>
            <div class="ir-p" style="margin-top:2px">{first}’s meetup spot · confirm plans by text</div>
            {!isOwner ? <button type="button" class="meet-link" id="meetMid">Request meet midway</button> : null}
            {!isOwner ? <div class="meet-ask" id="meetAsk" hidden><label for="meetFrom">WHERE ARE YOU COMING FROM?</label><div style="display:flex;gap:6px;margin-top:6px"><input id="meetFrom" placeholder="e.g. Bedford & N 7th" /><button type="button" id="meetGo">Midway</button></div></div> : null}
            {!isOwner ? <div class="meet-after" id="meetAfter" hidden><button type="button" id="meetChange">✎ Change</button><button type="button" id="meetBack">↺ {first}’s spot</button></div> : null}
          </div>
        </details>
        {(it.status === 'live' && !it.demo) || isOwner ? (
        <details class={'ir' + (isOwner ? ' own-off' : '')}>
          <summary><small>How much</small><b class="ir-v ir-$" id="howSum">{it.price_cents === 0 ? 'Free' : money(it.price_cents) + '/day'}</b>{credit && !creditHere ? <span class="ir-note">{money(credit)} off works on items $15/day and up</span> : null}{chev}</summary>
          <div class="ir-x"><div class="charges" id="charges" hidden /></div>
        </details>) : null}
      </section>); })()}
      {!u && creditOk(it.price_cents) ? <div style="height:84px"></div> : null /* room for the floating phone/$5 OFF bar; logged in there is no bar, so no gap */}
      {it.demo ? <div class="flash" id="demoNote" hidden style="margin:0 16px 90px">This one’s a demo — Iowa City is a preview of what a Lendo neighborhood looks like full. Nothing gets charged. <a href="/list">List your real stuff →</a></div> : null}
      {!isOwner && it.status === 'live' ? (
        <div class="rentbar">
          
          {it.demo ? <button class="btn pri" style="flex:1" id="rentBtn" type="button" onclick="document.getElementById('demoNote').hidden=false;this.textContent='DEMO LISTING'">RENT IT</button> : <button class="btn pri" style="flex:1" id="rentBtn" disabled form="rentForm" type="submit">{it.price_cents === 0 ? 'PICK DAYS TO BORROW' : 'PICK DAYS TO RENT'}</button>}
        </div>
      ) : isOwner ? <div class="rentbar"><button class="btn pri own-off" style="flex:1" id="rentBtn" type="button" disabled>{it.price_cents === 0 ? 'PICK DAYS TO BORROW' : 'PICK DAYS TO RENT'}</button><a class="btn" href={'/listings/' + it.id + '/edit'} style="flex:none;padding:0 20px">Edit</a></div> : null}
      {raw(`<script>
(function(){var P=${it.price_cents},W=${it.week_cents || 0},TX=${taxRateFor(it.lat, it.lng)},CR=${creditHere},CRX=${credit && !creditHere ? credit : 0};var bs=[].slice.call(document.querySelectorAll('#days button[data-day]'));var s=null,e=null,TODAY=(bs[0]&&bs[0].classList.contains('today'))?bs[0].dataset.day:null;
var MIN=${MIN_RENT_CENTS};function price(n){if(P<=0)return 0;var r=n*P;if(W)r=Math.min(Math.floor(n/7)*W+(n%7)*P,Math.ceil(n/7)*W);return Math.max(MIN,r)}
function fmt(c){var d=c/100;return '$'+(Number.isInteger(d)?d:d.toFixed(2))}
function nx(d,k){return new Date(Date.parse(d)+k*864e5).toISOString().slice(0,10)}
/* a rental day = 24h: pick up on s, return on e (the day after the last rented day) · n = e − s */
function paint(){offer();var sn=document.getElementById('sameNote');if(sn){var SQ=new URLSearchParams(location.search);sn.hidden=!(SQ.get('same')&&s&&e&&(s!==SQ.get('start')||e!==SQ.get('end')))}var ws=document.getElementById('whenSum');if(ws)ws.innerHTML=s&&e?wd(s)+' → '+wd(e)+' <span class="ir-m">'+Math.max(1,Math.round((Date.parse(e)-Date.parse(s))/864e5))+(Math.round((Date.parse(e)-Date.parse(s))/864e5)>1?' days':' day')+'</span>':pend?'Tap return date':'Pick days';if(s&&e&&bs.some(function(x){return x.classList.contains('later')&&x.dataset.day<=e}))more();var hn=s&&e?Math.max(1,Math.round((Date.parse(e)-Date.parse(s))/864e5)):0;if(paint._r&&hn&&hn<=5&&hn!==paint._n&&window.lendoHand)lendoHand(hn);paint._n=hn;paint._r=1;var ch=document.getElementById('calHint');if(ch)ch.hidden=!pend;bs.forEach(function(b){var d=b.dataset.day;b.classList.toggle('on',!!s&&!!e&&d>=s&&d<=e);b.dataset.tag=!s?'':d===s?'pickup':d===e?'return':'';});var btn=document.getElementById('rentBtn');if(s&&e){var n=Math.max(1,Math.round((Date.parse(e)-Date.parse(s))/864e5));var r=price(n);btn.disabled=false;var wk=W&&r<n*P;btn.textContent=P===0?'BORROW FOR FREE':'RENT '+(n===1&&s===TODAY?'TODAY':n===7&&wk?'1 WEEK':n+(n===1?' DAY':' DAYS'))+' · '+fmt(Math.max(0,r-CR)+Math.round(Math.max(0,r-CR)*TX))+(wk?' · WEEK RATE':'');document.querySelectorAll('#quick button').forEach(function(x){x.classList.toggle('pri',x.dataset.q==='7'?(wk&&n%7===0):!(wk&&n%7===0))});document.getElementById('start').value=s;document.getElementById('end').value=nx(e,-1);charges(n,r)}else{btn.disabled=true;btn.textContent=(P===0?'PICK DAYS TO BORROW':'PICK DAYS TO RENT');charges(0,0)}}
function charges(n,r){var el=document.getElementById('charges');if(!el)return;if(P===0){var h0=document.getElementById('howSum');if(h0)h0.textContent='Free';el.innerHTML='<div class="chg-only">Free to borrow · no charge, no card hold</div>';el.hidden=false;return}if(!n){el.hidden=true;var hs=document.getElementById('howSum');if(hs)hs.textContent=fmt(P)+'/day';return}var cr=CR?Math.min(CR,r):0,tax=Math.round((r-cr)*TX),full=n*P;var rows=[[(W&&r<full?(n===7?'1 week':n+' days')+' <s>'+fmt(full)+'</s>':fmt(P)+' × '+n+(n===1?' day':' days')),fmt(r)]];var lift=P>0&&n*P<MIN&&r===MIN;if(lift)rows[0]=[n+(n===1?' day':' days')+' <small>'+fmt(MIN)+' min charge</small>',fmt(MIN)];if(cr)rows.push(['First rental credit','−'+fmt(cr),'cr']);if(tax)rows.push([TXL,fmt(tax)]);var tot=r-cr+tax;var hs=document.getElementById('howSum');if(hs)hs.innerHTML=cr?fmt(tot)+' <s>'+fmt(r+Math.round(r*TX))+'</s><span class="ir-pill">'+fmt(cr)+' off applied</span>':fmt(tot);el.innerHTML=rows.map(function(x){return '<div class="chg'+(x[2]?' '+x[2]:'')+'"><span>'+x[0]+'</span><span>'+x[1]+'</span></div>'}).join('')+'<div class="chg tot"><span>Total</span><span>'+fmt(tot)+'</span></div>'+'<div class="chg-only">Charged only if the owner agrees to rent to you</div>'+(CRX?'<div class="chg-note">'+fmt(CRX)+' off works on items $15/day and up</div>':'')+(HOLD?'<div class="hold-line"><b>'+HOLD+' card hold at pickup</b> · like a hotel check-in, not a charge · gone within 24h of return · used only for damage or a late return, after a fair review · <a href="/how#hold">How holds work</a></div>':'');el.hidden=false}
var TXL=${JSON.stringify(taxLabel(taxRateFor(it.lat, it.lng)))},pend=false,HOLD=${JSON.stringify(hold.cents > 0 ? money(hold.cents) : '')};
/* under the $5 minimum: offer the extra days that cost nothing more, only when those days are open (the owner still says yes or no) */
function offer(){var o=document.getElementById('sameOffer');if(!o)return;o.hidden=true;if(!s||!e||P<=0||W)return;var n=Math.round((Date.parse(e)-Date.parse(s))/864e5),same=Math.floor(MIN/P);if(same<=n)return;var to=nx(s,same);for(var k=0;k<same;k++){var d=nx(s,k),m=bs.filter(function(x){return x.dataset.day===d})[0];if(!m||m.disabled)return}if(!bs.some(function(x){return x.dataset.day===to}))return;o.textContent='Same '+fmt(MIN)+' for '+same+' days';o.dataset.to=to;o.hidden=false}
(function(){var o=document.getElementById('sameOffer');if(o)o.addEventListener('click',function(){e=o.dataset.to;pend=false;paint()})})();
var SMS=${JSON.stringify(!u && !it.demo && (c.env.LENDO_NUMBER || '') ? 'sms:+1' + (c.env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10) + '?&body=' : '')},NM=${JSON.stringify(it.name).replace(/</g, '\\u003c')},REF=${JSON.stringify(it.id.replace(/^l_/, ''))};
function md(d){return (+d.slice(5,7))+'/'+(+d.slice(8,10))}
function wd(d){return ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][new Date(d+'T12:00:00Z').getUTCDay()]+' '+md(d)}
function more(){var g=document.getElementById('days'),h=document.getElementById('daysHd'),m=document.getElementById('daysMore');if(!g||!g.classList.contains('wk'))return;g.classList.remove('wk');if(h)h.classList.remove('wk');if(m)m.hidden=true}
(function(){var m=document.getElementById('daysMore');if(m)m.addEventListener('click',more)})();
var rf=document.getElementById('rentForm');if(rf&&SMS)rf.addEventListener('submit',function(ev){if(!s||!e)return;if(matchMedia('(pointer:coarse)').matches){ev.preventDefault();location.href=SMS+encodeURIComponent('Rent '+NM+' '+md(s)+'-'+md(e)+' · ref '+REF);var b=document.getElementById('rentBtn');b.textContent='SEND THE TEXT · LENDO TEXTS BACK A LINK'}});
document.querySelectorAll('#quick button').forEach(function(q){q.addEventListener('click',function(){var n=+q.dataset.q,free=bs.filter(function(x){return !x.disabled});for(var i=0;i<free.length;i++){var ok=true,a=free[i].dataset.day,z=null;for(var k=0;k<n;k++){var dd=new Date(Date.parse(a)+k*864e5).toISOString().slice(0,10);var m=bs.filter(function(x){return x.dataset.day===dd})[0];if(!m||m.disabled){ok=false;break}z=dd}if(ok){s=a;e=nx(z,1);pend=false;break}}document.querySelectorAll('#quick button').forEach(function(x){x.classList.toggle('pri',x===q)});paint()})});
bs.forEach(function(b){b.addEventListener('click',function(){var d=b.dataset.day;document.querySelectorAll('#quick button').forEach(function(x){x.classList.remove('pri')});if(b.disabled)return;if(!pend||d<=s){s=d;e=nx(d,1);pend=true}else{var ok=true;bs.forEach(function(x){if(x.disabled&&x.dataset.day>=s&&x.dataset.day<d)ok=false});if(!ok){s=d;e=nx(d,1);pend=true}else{e=d;pend=false}}paint()})});
(function(){var im=document.querySelector('img.trimme');if(!im)return;var go=function(){try{var c=document.createElement('canvas');c.width=im.naturalWidth;c.height=im.naturalHeight;var g=c.getContext('2d');g.drawImage(im,0,0);var d=g.getImageData(0,0,c.width,c.height).data,x0=c.width,y0=c.height,x1=0,y1=0;for(var y=0;y<c.height;y++)for(var x=0;x<c.width;x++){if(d[(y*c.width+x)*4+3]>8){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y}}if(x1<=x0)return;var p=6,w=x1-x0+1+p*2,h=y1-y0+1+p*2,o=document.createElement('canvas');o.width=w;o.height=h;o.getContext('2d').drawImage(c,x0-p,y0-p,w,h,0,0,w,h);im.src=o.toDataURL();im.classList.remove('trimme')}catch(e){}};if(im.complete&&im.naturalWidth)go();else im.addEventListener('load',go,{once:true})})();
var Q=new URLSearchParams(location.search),qs=Q.get('start'),qe=Q.get('end'),has=function(d){return bs.some(function(x){return x.dataset.day===d&&!x.disabled})};
if(qs&&qe&&qe>qs&&has(qs)){s=qs;e=qe;pend=false;paint();var rb=document.querySelector('.rentbar');if(rb)rb.scrollIntoView({block:'end'})}
else if(TODAY&&!bs[0].disabled){s=TODAY;e=nx(TODAY,1);pend=false;paint()}
var mm=document.getElementById('meetMid');if(mm){var M0={n:document.getElementById('meetName').textContent,l:document.getElementById('meetLine').textContent,b:document.querySelector('.meet-lbl').textContent},af=document.getElementById('meetAfter');mm.addEventListener('click',function(){document.getElementById('meetAsk').hidden=false;mm.hidden=true;af.hidden=true;document.getElementById('meetFrom').focus()});document.getElementById('meetChange').addEventListener('click',function(){af.hidden=true;document.getElementById('meetAsk').hidden=false;document.getElementById('meetFrom').focus()});document.getElementById('meetBack').addEventListener('click',function(){af.hidden=true;mm.hidden=false;document.getElementById('meetFromVal').value='';document.getElementById('meetName').textContent=M0.n;document.getElementById('meetLine').textContent=M0.l;document.querySelector('.meet-lbl').textContent=M0.b});document.getElementById('meetGo').addEventListener('click',function(){var v=document.getElementById('meetFrom').value.trim();if(v.length<3)return;document.getElementById('meetFromVal').value=v;var nm=document.getElementById('meetName'),ln=document.getElementById('meetLine');nm.textContent='Finding a spot…';ln.textContent='';document.getElementById('meetAsk').hidden=true;document.querySelector('.meet-lbl').textContent='MIDWAY MEETUP SPOT';af.hidden=false;fetch('/api/meetup/preview?listing=${it.id}&from='+encodeURIComponent(v)).then(function(r){return r.json()}).then(function(j){var sp=j.spots&&j.spots[0];if(sp){nm.textContent=sp.name;ln.textContent=(sp.address||'')+(sp.walk_owner_min!=null&&sp.walk_renter_min!=null?' · ~'+sp.walk_renter_min+' min for you, ~'+sp.walk_owner_min+' for them':'')}else{nm.textContent='Midway spot';ln.textContent='we’ll pick a café by text once it’s a go'}}).catch(function(){nm.textContent='Midway spot';ln.textContent='we’ll pick a café by text once it’s a go'})})}
})();
</script>`)}
    </Layout>
  );
};
browse.get('/i/:id', async (c) => {
  // old links → readable URL when there is one
  const r = await c.env.DB.prepare('SELECT l.slug, u.handle FROM listings l JOIN users u ON u.id = l.owner_id WHERE l.id = ?').bind(c.req.param('id')).first<{ slug: string | null; handle: string | null }>().catch(() => null);
  if (r?.slug && r.handle) { const qs = new URL(c.req.url).search; return c.redirect(`/${r.handle}/${r.slug}${qs}`, 301); } /* keep ?utm_source etc */
  return itemPage(c, c.req.param('id'));
});

browse.post('/i/:id/save', async (c) => {
  const u = c.get('user');
  if (!u) return c.redirect('/login?next=' + encodeURIComponent('/i/' + c.req.param('id')));
  const lid = c.req.param('id');
  const ex = await c.env.DB.prepare('SELECT 1 FROM saved WHERE user_id = ? AND listing_id = ?').bind(u.id, lid).first();
  if (ex) await c.env.DB.prepare('DELETE FROM saved WHERE user_id = ? AND listing_id = ?').bind(u.id, lid).run();
  else await c.env.DB.prepare('INSERT INTO saved (user_id, listing_id, created_at) VALUES (?,?,?)').bind(u.id, lid, Date.now()).run();
  await logEvent(c.env.DB, ex ? 'item.unsaved' : 'item.saved', { user: u.id, listing: lid });
  return c.redirect('/i/' + lid);
});

browse.post('/saved/alert', async (c) => {
  const u = c.get('user'); if (!u) return c.redirect('/login?next=/saved');
  const q = String((await c.req.parseBody()).q || '');
  const here = u.lat != null && u.lng != null ? [u.lng, u.lat] : hereOf(c, u);
  const sid = here ? await saveSearch(c.env, u, q, here[1], here[0], u.hood || null) : null;
  if (sid) await logEvent(c.env.DB, 'alert.saved', { user: u.id, data: { q: q.slice(0, 40), via: 'saved page' } });
  return c.redirect('/saved');
});
browse.get('/saved', async (c) => {
  const u = c.get('user');
  if (!u) return c.redirect('/login?next=/saved');
  const rows = await c.env.DB.prepare(`SELECT l.* FROM saved s JOIN listings l ON l.id = s.listing_id WHERE s.user_id = ? AND l.status != 'removed' ORDER BY s.created_at DESC`).bind(u.id).all<Listing>();
  const ph = await firstPhotos(c.env.DB, rows.results.map(r => r.id));
  const al = (await c.env.DB.prepare('SELECT id, query, hood, active FROM saved_searches WHERE user_id = ? ORDER BY active DESC, created_at DESC LIMIT 100').bind(u.id).all<{ id: string; query: string; hood: string | null; active: number }>().catch(() => ({ results: [] as any[] }))).results;
  return c.html(
    <Layout title="Saved" user={u}>
      {/* saved searches first (Scott, 11/25): set one right here, few words */}
      <section class="sv-top">
        <h2 class="qh" style="margin:0 0 4px">Get a text when it’s listed</h2>
        <form method="post" action="/saved/alert" class="sv-add">
          <input name="q" placeholder="Snowblower, projector…" maxlength={40} required minlength={3} autocomplete="off" enterkeyhint="done" />
          <button type="submit">Save</button>
        </form>
        <p class="hint" style="margin:8px 0 0">Searches on the map or grid save here too</p>
        {al.length ? <div class="sv-list">{al.map(r => (
          <form method="post" action={`/alerts/${r.id}/toggle`} class={'sv-row' + (r.active ? '' : ' off')}>
            <input type="hidden" name="back" value="/saved" />
            <span><b>{r.query}</b><small>{r.hood ? `near ${r.hood}` : 'nearby'}{r.active ? '' : ' · off'}</small></span>
            <button>{r.active ? 'Turn off' : 'Turn on'}</button>
          </form>))}</div> : null}
      </section>
      <h2 class="qh" style="margin:18px 16px 8px;font-size:20px">Saved items</h2>
      <div class="itemgrid">
        {rows.results.length ? rows.results.map(it => (
          <a class="itemcard" href={'/i/' + it.id}>{ph[it.id] ? <img src={'/c/' + ph[it.id]} data-trim="1" alt="" /> : <div class="ph">no photo</div>}<div class="b"><div class="pr">{money(it.price_cents)}<span style="font-size:11px;font-weight:700">/day</span></div><div class="nm">{it.name}</div></div></a>
        )) : <div class="hint" style="grid-column:1/-1;padding:4px 16px 24px">None yet · tap the heart on an item</div>}
      </div>
    </Layout>
  );
});

// ---------- Profile ----------
export const personPage = async (c: Ctx, uid: string) => {
  const u = c.get('user');
  const who = await userById(c.env.DB, uid);
  if (!who) return c.notFound();
  const me = u?.id === who.id;
  const rep = await reputation(c.env.DB, who.id);
  const items = await c.env.DB.prepare(`SELECT * FROM listings WHERE owner_id = ? AND ${me ? "status != 'removed'" : "status = 'live'"} ORDER BY created_at DESC`).bind(who.id).all<Listing>();
  const showPay = me ? !!(who as any).stripe_account_id || (await payoutWaiting(c.env, who.id)) > 0 : false; /* only when money is waiting (Scott, 11/30) */
  const earned = me ? await c.env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(payout_cents, rent_cents)),0) + COALESCE((SELECT SUM(COALESCE(x.payout_cents, x.rent_cents)) FROM rental_extensions x JOIN rentals r2 ON r2.id = x.rental_id WHERE r2.owner_id = ?1 AND x.status = 'confirmed'),0) s, COUNT(*) n FROM rentals WHERE owner_id = ?1 AND status IN ('confirmed','picked_up','returned','closed')`).bind(who.id).first<{ s: number; n: number }>().catch(() => null) : null;
  const just = me ? c.req.query('just') : null;
  const saved = me ? c.req.query('saved') : null;
  const ph = await firstPhotos(c.env.DB, items.results.map(r => r.id));
  /* rentals per item, for the "Most rented" sort */
  const rentN: Record<string, number> = Object.fromEntries((await c.env.DB.prepare(`SELECT listing_id id, COUNT(*) n FROM rentals WHERE owner_id = ? AND status IN ('confirmed','picked_up','returned','closed') GROUP BY listing_id`).bind(who.id).all<{ id: string; n: number }>()).results.map(r => [r.id, r.n]));
  const reviews = await c.env.DB.prepare(`SELECT r.renter_rating st, r.renter_review rv, r.updated_at at, u.name nm, l.name item, 'as owner' tag FROM rentals r JOIN users u ON u.id = r.renter_id JOIN listings l ON l.id = r.listing_id WHERE r.owner_id = ? AND r.renter_rating IS NOT NULL
    UNION ALL SELECT r.owner_rating, r.owner_review, r.updated_at, u.name, l.name, 'as renter' FROM rentals r JOIN users u ON u.id = r.owner_id JOIN listings l ON l.id = r.listing_id WHERE r.renter_id = ? AND r.owner_rating IS NOT NULL ORDER BY at DESC LIMIT 50`).bind(who.id, who.id).all<{ st: number; rv: string | null; at: number; nm: string | null; item: string; tag: string }>();
  const promoNyc = me ? NYC_CAP - await nycLeft(c.env.DB) : 0;
  const promoN = me ? ((await c.env.DB.prepare(`SELECT COUNT(*) n FROM listings WHERE owner_id = ? AND status IN ('live','paused') AND demo = 0`).bind(who.id).first<{ n: number }>())?.n ?? 0) : null;
  // 👍 count across everything neighbors said about them (as owner and as customer)
  const th = await c.env.DB.prepare(`SELECT SUM(st >= 3) up, COUNT(*) n FROM (SELECT renter_rating st FROM rentals WHERE owner_id = ?1 AND renter_rating IS NOT NULL UNION ALL SELECT owner_rating FROM rentals WHERE renter_id = ?1 AND owner_rating IS NOT NULL)`).bind(who.id).first<{ up: number; n: number }>().catch(() => null);
  const since = new Date(who.created_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  const nItems = items.results.length;
  return c.html(
    <Layout title={who.name || 'Neighbor'} headerCenter={<span />} user={u} flash={just ? "It's live. Anyone nearby can rent it now" : null}>
      <section class="sec" style="border-bottom:0">
        <div class="pf-head">
          {(() => {
            // their things orbit the photo (up to 8)
            const orb = items.results.slice(0, 8), R = 55; // ~35% of each item overlaps the photo
            return <div class="pf-orbit">
              <Avatar name={who.name} photo={who.photo_key} size={96} />
              <div class="pf-ring">{orb.map((it, i) => { const a = (-90 + i * (360 / Math.max(orb.length, 6))) * Math.PI / 180; const src = it.avatar_key || ph[it.id];
                return <a class={'pf-sat' + (it.avatar_key ? '' : ' ph')} href={'/i/' + it.id} style={`left:${(75 + Math.cos(a) * R - 22).toFixed(1)}px;top:${(75 + Math.sin(a) * R - 22).toFixed(1)}px`} title={it.name}>{src ? <img src={it.avatar_key ? '/p/' + src : '/c/' + src + '?s=200'} alt="" data-trim="1" /> : <span>{it.emoji || '📦'}</span>}</a>; })}</div>
            </div>;
          })()}
          <div style="flex:1;min-width:0">
            <div class="pf-name">{me ? who.name || 'Neighbor' : shortName(who.name)}</div>
            <div class="pf-sub">{who.hood || ''}{who.hood ? <br /> : null}Lendo since {since}</div>
            <SocialIcons u={who} />
            {me && (who as any).handle ? <div class="pf-links"><span class="pf-link">lendo.co/{(who as any).handle}</span><button type="button" class="pf-share" onclick={`var u=location.origin+location.pathname;navigator.share?navigator.share({text:'My stuff for rent on Lendo',url:u}):(navigator.clipboard.writeText(u),toast('Link copied'))`} aria-label="Share my page"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7.5 7.5L12 3l4.5 4.5" fill="none" stroke="#1E3A2B" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /><path d="M6 11H5v10h14V11h-1" fill="none" stroke="#1E3A2B" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg></button></div> : null}
          </div>
          {!me ? <Flag kind="user" target={who.id} back={'/u/' + who.id} user={c.get('user')} cls="pf-flag" /> : null}
          {me ? <a class="pf-editbtn" href="/profile/edit" aria-label="Edit profile"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" fill="none" stroke="#1E3A2B" stroke-width="2.2" stroke-linejoin="round" /><path d="M13.5 6.5l4 4" stroke="#1E3A2B" stroke-width="2.2" /></svg></a> : null}
        </div>
        {me ? <div class="pf-earn"><span><b>{money(earned?.s || 0)}</b> earned · {earned?.n || 0} rental{earned?.n === 1 ? '' : 's'}</span>{showPay ? <a href="/payout">Get paid</a> : null}</div> : null}
        {me ? <a class="btn pri full" style="margin-top:12px" href="/list">LIST MORE STUFF</a> : null}
        {me && promoN !== null && (() => { const h = hereOf(c, who); return !!h && inNycMetro(h[0], h[1]); })() ? (
          <div style="margin-top:14px">
            <PromoCard slim mine={promoN} nyc={promoNyc} />
            <div class="hint" style="margin-top:8px">{promoN >= 10 ? '10 of 10 · Lendo will text you to set up a 2-min FaceTime to check the items · $10 paid out by Stripe · plus a $10 free rental' : 'Then a 2-min FaceTime to check the items · $10 paid out by Stripe · plus a $10 free rental'}</div>
          </div>
        ) : null}
        <div class="pfcard">
          {saved ? <i hidden data-lh="nod"></i> : null}
          <div class="pfband">{nItems ? `${nItems} thing${nItems === 1 ? '' : 's'} to rent` : 'Nothing listed yet'}</div>
          {nItems ? <div class="pfbody">
            {nItems > 6 ? <div class="psort" id="psort" role="group" aria-label="Sort">{[['new', 'Newest'], ['price', 'Price'], ['az', 'A–Z'], ['rented', 'Most rented'], ...(me && items.results.some(r => r.status !== 'live') ? [['paused', 'Paused']] : [])].map(([k, t], i) => <button type="button" data-s={k} class={i === 0 ? 'on' : ''}>{t}</button>)}</div> : null}
            <div class="pgrid" id="pgrid">
            {items.results.map(it => (
              <a class={'pitem' + (it.id === just ? ' just' : '') + (me && it.status !== 'live' ? ' off' : '')} href={'/i/' + it.id} data-t={String(it.created_at)} data-p={String(it.price_cents)} data-n={it.name.toLowerCase()} data-r={String(rentN[it.id] || 0)} data-off={me && it.status !== 'live' ? '1' : '0'}>
                <div class="pic">
                  {it.avatar_key ? <img src={'/p/' + it.avatar_key} alt="" data-trim="1" /> : ph[it.id] ? <img src={'/c/' + ph[it.id] + '?s=300'} alt="" data-trim="1" loading="lazy" /> : <span style="font-size:44px">{it.emoji || '📦'}</span>}
                </div>
                <span class="ptag">{money(it.price_cents)}<small>/day</small></span>
                <div class="pnm">{it.name}</div>
                {me && it.status !== 'live' ? <div class="pstat">{it.status === 'review' ? 'Checking the photo' : 'Paused'}</div> : null}
                {me ? <object><a class="pedit" href={'/listings/' + it.id + '/edit'} aria-label={'Edit ' + it.name}><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" fill="none" stroke="#1E3A2B" stroke-width="2.2" stroke-linejoin="round" /><path d="M13.5 6.5l4 4" stroke="#1E3A2B" stroke-width="2.2" /></svg></a></object> : null}
              </a>
            ))}
          </div>
          {nItems > 6 ? raw(`<script>(function(){var g=document.getElementById('pgrid'),bar=document.getElementById('psort');if(!g||!bar)return;var K='lendo_psort',dir={price:-1};
function go(k){var L=[].slice.call(g.children),f={new:function(a,b){return b.dataset.t-a.dataset.t},price:function(a,b){return dir.price*(a.dataset.p-b.dataset.p)||b.dataset.t-a.dataset.t},az:function(a,b){return a.dataset.n<b.dataset.n?-1:a.dataset.n>b.dataset.n?1:0},rented:function(a,b){return b.dataset.r-a.dataset.r||b.dataset.t-a.dataset.t},paused:function(a,b){return b.dataset.off-a.dataset.off||b.dataset.t-a.dataset.t}}[k];if(!f)return;L.sort(f).forEach(function(x){g.appendChild(x)});
[].forEach.call(bar.children,function(b){b.classList.toggle('on',b.dataset.s===k);if(b.dataset.s==='price')b.textContent='Price '+(dir.price<0?'↓':'↑')});try{localStorage.setItem(K,k+(k==='price'?':'+dir.price:''))}catch(e){}}
bar.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;var k=b.dataset.s;if(k==='price'&&b.classList.contains('on'))dir.price=-dir.price;go(k)});
try{var v=(localStorage.getItem(K)||'').split(':');if(v[1])dir.price=+v[1];if(v[0]&&bar.querySelector('[data-s="'+v[0]+'"]'))go(v[0])}catch(e){}})();</script>`) : null}
          </div> : null}
        </div>
        <div class="pfcard">
          {saved ? <i hidden data-lh="nod"></i> : null}
          <div class="pfband">{th?.n ? `👍 ${th.up || 0} of ${th.n} neighbor${th.n === 1 ? '' : 's'}` : 'No reviews yet'}</div>
          {reviews.results.length ? <div class="pfbody">
            {reviews.results.map(r => (
              <div class="prev">
                <div class="q">{r.st >= 3 ? '👍' : '👎'} {r.rv ? `“${r.rv}”` : (r.st >= 3 ? 'Thumbs up' : 'Thumbs down')}</div>
                <div class="w">{firstName(r.nm)} · {r.item} · {new Date(r.at).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' })}</div>
              </div>
            ))}
          </div> : null}
        </div>
      </section>
      
      {false && nItems >= 10 ? <> {/* number bounce paused 11/23 (Scott) */}
        <script src="/pinball.js"></script>
        {raw(`<script>lendoBounce(${JSON.stringify(String(nItems))}, ${Math.min(nItems, 40)}, 5000)</script>`)}
      </> : null}
    </Layout>
  );
};
browse.get('/u/:id', async (c) => {
  const r = await c.env.DB.prepare('SELECT handle FROM users WHERE id = ?').bind(c.req.param('id')).first<{ handle: string | null }>().catch(() => null);
  if (r?.handle) return c.redirect(`/${r.handle}`, 301);
  return personPage(c, c.req.param('id'));
});

browse.get('/profile/edit', async (c) => {
  const u = c.get('user');
  if (!u) return c.redirect('/login?next=/profile/edit');
  const spotsArr: string[] = (() => { try { return u.pickup_spots ? JSON.parse(u.pickup_spots) : []; } catch { return []; } })();
  return c.html(
    <Layout title="Edit profile" user={u} back={'/u/' + u.id} flashErr={c.req.query('err') === 'taken' ? 'That link is taken — try another' : c.req.query('err') === 'handle' ? 'Links use 2–24 lowercase letters, numbers or dashes' : undefined}>
      <form class="qs" data-mode="menu" method="post" action="/profile/edit" enctype="multipart/form-data" style="padding:12px 16px 40px">
        <div class="qmenu">
          <button type="button" class="qrow" data-q="photo"><b>Photo</b><span>{u.photo_key ? 'Added' : 'None yet'}</span></button>
          <button type="button" class="qrow" data-q="name"><b>Name</b><span>{u.name || 'Not set'}</span></button>
          <button type="button" class="qrow" data-q="home"><b>Home</b><span>{[u.cross_streets, u.hood].filter(Boolean).join(' · ') || 'Not set'}</span></button>
          <button type="button" class="qrow" data-q="spot"><b>Meetup spot</b><span>{spotsArr[0] || 'Not set'}</span></button>
          <button type="button" class="qrow" data-q="link"><b>Lendo link</b><span>{(u as any).handle ? 'lendo.co/' + (u as any).handle : 'Not set'}</span></button>
          <button type="button" class="qrow" data-q="social"><b>Instagram, X, LinkedIn</b><span>{SOCIALS.filter(sc => (u as any)[sc.k]).length ? SOCIALS.filter(sc => (u as any)[sc.k]).map(sc => sc.k === 'ig' ? 'Instagram' : sc.k === 'x' ? 'X' : 'LinkedIn').join(', ') : 'None'}</span></button>
        </div>
        <div class="q" data-q="photo" hidden><h2 class="qh">Your photo</h2>
        <PhotoField name={u.name} photo={u.photo_key} label="Your photo (optional)" />
        </div>
        <div class="q" data-q="name" hidden><h2 class="qh">Your name</h2><p class="hint" style="margin:-4px 0 10px">First and last · others see first name and last initial</p>
        <label class="field"><span>Name</span><input name="name" value={u.name || ''} placeholder="Fiona Smith" required maxlength={40} /></label>
        </div>
        <div class="q" data-q="home" hidden><h2 class="qh">Where’s home?</h2>
          <div class="homebox" data-token={c.env.MAPBOX_PUBLIC_TOKEN || ''} data-cross={u.cross_streets || ''} data-hood={u.hood || ''} data-has={u.lat != null ? '1' : ''} data-addr={u.address || ''} />
          <script src="/home.js"></script>
        </div>
        <div class="q" data-q="spot" hidden><h2 class="qh">Meetup spot</h2>
        <div class="field"><span>Meetup spot (customers see it)</span>
          <input type="hidden" name="pickup_spots_json" id="spotsVal" />
          <div id="spotsPick" class="spotpick" />
        </div>
        <script src="/spots.js"></script>
        {raw(`<script>lendoSpots({root:'spotsPick',input:'spotsVal',token:${JSON.stringify(c.env.MAPBOX_PUBLIC_TOKEN || '')},center:${u.lat != null && u.lng != null ? JSON.stringify([u.lng, u.lat]) : 'null'},cross:${JSON.stringify(u.cross_streets || '')},initial:${JSON.stringify(spotsArr).replace(/</g, '\\u003c')}})</script>`)}
        </div>
        <div class="q" data-q="link" hidden><h2 class="qh">Your Lendo link</h2>
        <label class="field" id="handle"><span>Your Lendo link (you can change it)</span><div style="display:flex;align-items:center;gap:2px"><b style="font-size:16px;color:#6F6A60">lendo.co/</b><input name="handle" value={(u as any).handle || ''} placeholder="yourname" pattern="[a-z0-9][a-z0-9-]{1,23}" maxlength={24} autocapitalize="none" autocomplete="off" style="flex:1" /></div></label>
        </div>
        <div class="q" data-q="social" hidden><h2 class="qh">Instagram, X, LinkedIn</h2>
        <div class="field"><span>Your Instagram, X, LinkedIn (optional — shown as icons on your profile)</span>
          {SOCIALS.map(sc => <div class="soc-in"><span class="soc-ic">{sc.svg}</span><b>{sc.pre}</b><input name={'soc_' + sc.k} value={(u as any)[sc.k] || ''} placeholder="yourname" maxlength={120} autocomplete="off" autocapitalize="off" /></div>)}
        </div>
        </div>
        <div class="qsave" hidden><button class="btn pri full" type="submit">Save</button><button type="button" class="lg-alt qback">Back</button></div>
        <script src="/steps.js"></script>
        
      </form>
    </Layout>
  );
});

browse.post('/profile/edit', async (c) => {
  const u = c.get('user');
  if (!u) return c.redirect('/login');
  const f = await c.req.parseBody();
  await c.env.DB.prepare('UPDATE users SET ig = ?, x = ?, linkedin = ? WHERE id = ?').bind(socialHandle('ig', f.soc_ig), socialHandle('x', f.soc_x), socialHandle('linkedin', f.soc_linkedin), u.id).run().catch(e => console.warn('socials', e));
  if (f.photo) { const k = await saveUserPhoto(c.env, u.id, f.photo).catch(e => { console.warn('photo save', e); return null; }); await logEvent(c.env.DB, k ? 'profile.photo' : 'profile.photo_failed', { user: u.id, data: { key: k } }); }
  const hNew = String(f.handle || '').trim().toLowerCase();
  if (hNew && hNew !== (u as any).handle) {
    if (!handleOk(hNew)) return c.redirect('/profile/edit?err=handle');
    const taken = await c.env.DB.prepare('SELECT 1 FROM old_handles WHERE handle = ? AND user_id != ?').bind(hNew, u.id).first().catch(() => null);
    if (taken) return c.redirect('/profile/edit?err=taken');
    const r = await c.env.DB.prepare('UPDATE users SET handle = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE handle = ?)').bind(hNew, u.id, hNew).run().catch(() => null);
    // the old link keeps working
    if (r?.meta.changes && (u as any).handle) await c.env.DB.prepare('INSERT OR REPLACE INTO old_handles (handle, user_id, created_at) VALUES (?,?,?)').bind((u as any).handle, u.id, Date.now()).run().catch(() => {});
    if (!r?.meta.changes) return c.redirect('/profile/edit?err=taken');
    await logEvent(c.env.DB, 'profile.handle', { user: u.id, data: { was: (u as any).handle ?? null, now: hNew } });
  }
  let spots: string[] = [];
  try { const j = JSON.parse(String(f.pickup_spots_json || '[]')); if (Array.isArray(j)) spots = j.map(s => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 1); /* one meetup spot per owner */ } catch { /* keep empty */ }
  /* home (map spot, cross streets, neighborhood, address) is saved by the Home step itself (/api/me/where); this form never touches it */
  await c.env.DB.prepare('UPDATE users SET name = ?, pickup_spots = ? WHERE id = ?').bind(String(f.name || '').trim().slice(0, 40) || u.name || null, spots.length ? JSON.stringify(spots) : null, u.id).run();
  const me = (await userById(c.env.DB, u.id))!;
  { /* what changed (name, hood, spot, address, socials) */
    const was: Record<string, unknown> = {}, now: Record<string, unknown> = {};
    for (const k of ['name', 'hood', 'pickup_spots', 'cross_streets', 'address', 'ig', 'x', 'linkedin'] as const) { const a = (u as any)[k] ?? null, b = (me as any)[k] ?? null; if (a !== b) { was[k] = a; now[k] = b; } }
    if (Object.keys(now).length) await logEvent(c.env.DB, 'profile.edited', { user: u.id, data: { was, now } });
  }
  if (me.lat != null && me.lng != null) {
    try { await assignHood(c.env, 'users', u.id, me.lat, me.lng); } catch (e) { console.warn('hood assign', e); }
    const orphans = await c.env.DB.prepare('SELECT id FROM listings WHERE owner_id = ? AND lat IS NULL').bind(u.id).all<{ id: string }>();
    for (const o of orphans.results) { const [fl, fg] = fuzz(me.lat, me.lng); await c.env.DB.prepare('UPDATE listings SET lat = ?, lng = ?, hood = COALESCE(hood, ?) WHERE id = ?').bind(fl, fg, me.hood, o.id).run(); try { await assignHood(c.env, 'listings', o.id, fl, fg); } catch {} }
  }
  return c.redirect('/u/' + u.id);
});

// ---------- How it works (was /about, "Why Lendo") ----------
browse.get('/about', (c) => c.redirect('/how', 301));
browse.get('/how-it-works', (c) => c.redirect('/how', 301));
browse.get('/how', (c) => {
  // TEMP placeholder copy (flywheel kept). Real copy: commit d47e814
  const u = c.get('user');
  const H2 = 'font-size:26px;font-weight:900;letter-spacing:-.02em;margin:0 0 10px';
  const STEPS: [string, string][] = [
    ['Zuvi', 'Tife ranezu so raplemo, ne grine ke romira ($8). Pa sopa za kenemi'],
    ['Pleta', 'Midudu soquata nonene talo, neraba paromi, ta zuvi tiba fe tane'],
    ['ZUM', 'Gri soquami tilo quarosen ZUM. Ta feramo mo. ZE, bo tizulu, quabo mo zalu'],
    ['Tiro + soqua', 'Lo boplepa nelovi. Sozaso zu pleduro qua ke bake'],
    ['Bano', 'Soba bo tavi lo sonoba sone. Ranosen fefefe quara bo tizulu mo ta du'],
  ];
  return c.html(
    <Layout title="How it works" user={u}>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5">
        <h2 style={H2}>Zu mi zusen</h2>
        <ol style="margin:0;padding-left:20px">
          {STEPS.map(([k, t]) => <li style="margin:0 0 8px"><b>{k}</b> · {t}</li>)}
        </ol>
        <p><b>15% zaqua, palo senso no zaqua ta mo tiba (fe tane no)</b></p>
        <a class="btn pri full" href="/list" style="margin-top:4px">Rent out your stuff</a>
      </section>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5;padding-top:0">
        <h2 style={H2}>Quo</h2>
        <p>Tavi zemi · Soba zemi · Soba plato · Nelo ranosen · Gri lessa · Pleta lessa</p>
      </section>
      <section class="sec" id="money" style="border-bottom:0;padding-top:0">
        <a href="/how-lendo-works.png?v=11"><img src="/how-lendo-works.png?v=11" alt="How Lendo works: Butterworth rents his guitar amp to Joe — listing, rental and claim, step by step, with each side's charges, holds and texts" loading="lazy" style="display:block;width:100%;max-width:600px;margin:0 auto;border-radius:16px;border:2px solid var(--ink)" /></a>
      </section>
      <section class="sec" id="hold" style="border-bottom:0;font-size:15px;line-height:1.5;padding-top:0">
        <h2 style={H2}>If something goes wrong</h2>
        <ul style="margin:0;padding-left:20px">
          <li style="margin:0 0 8px">Every rental has a card hold (like checking into a hotel, not a charge) for what the item is worth · it covers damage, missing parts, a late return (1 day’s rent per late day) or no return · released after it’s back on time and fine</li>
          <li style="margin:0 0 8px">Lendo’s AI sets what it’s worth, not the owner</li>
          <li style="margin:0 0 8px">A problem (damage, late, not back)? The owner reports it within 24h of the return · you each say your side, with photos</li>
          <li style="margin:0 0 8px">Lendo’s AI decides what’s owed, up to the hold · either of you can ask for one second look · then it’s final for you both</li>
          <li style="margin:0 0 8px">Owners get what’s decided, paid from the hold</li>
        </ul>
      </section>
      <figure class="flywheel" id="flywheel">
        <img src="/flywheel.svg" width="532" height="418" alt="The Lendo flywheel: more items listed, more convenient, more rentals, then more money saved and earned, more ratings and trust, more fun, and more neighbors met, which bring more people to try, which brings more items listed. At the center: more local connection and affordability." />
      </figure>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5;padding-top:0">
        <h2 style={H2}>Rasenpa</h2>
        <p>Tiro soqua talu ta tata neti ba bavi: Loza's Bomople &amp; Zadu Kenemi and ZZZ Ta-Rasen-Zu, mo grine keti za ke kebota</p>
        <p>Zavipa no sopa: “Ke ranezu tilo quarosen”</p>
        <p>Lendo soquata za neti, quara bo tizulu fe tane. Nelovi sozaso zu pleduro qua ke</p>
      </section>
    </Layout>
  );
});

// ---------- Privacy (basic; full TOS/PP later) ----------
browse.get('/privacy', (c) => {
  const u = c.get('user');
  const H2 = 'font-size:20px;font-weight:900;letter-spacing:-.02em;margin:18px 0 6px';
  const num = (c.env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10);
  const nice = num ? `(${num.slice(0, 3)}) ${num.slice(3, 6)}-${num.slice(6)}` : '';
  return c.html(
    <Layout title="Privacy Policy" user={u} promo={false}>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5">
        <h2 style="font-size:26px;font-weight:900;letter-spacing:-.02em;margin:0 0 4px">Privacy Policy</h2>
        <p class="hint" style="margin:0">Lendo · lendo.co · updated Nov 18, 2026</p>
        <p style="margin:12px 0 0">This Privacy Policy covers Lendo (lendo.co), the neighbor-to-neighbor rental service: what data Lendo collects and how it is used</p>
        <p style="margin:12px 0 0;font-weight:800">We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes.</p>
        <h3 style={H2}>Texts (SMS / iMessage)</h3>
        <ul style="margin:0;padding-left:20px">
          <li>Lendo texts only people who enter their phone number on lendo.co or text Lendo first</li>
          <li>Texts are for: login codes and links, rental requests (reply YES or NO), pickup and return updates, payment notices, and search alerts you turn on</li>
          <li>Message frequency varies with your rentals and alerts</li>
          <li>Msg &amp; data rates may apply</li>
          <li>Reply <b>STOP</b> to opt out anytime · reply <b>HELP</b> for help</li>
          <li><b>Mobile numbers and texting consent are never shared or sold to third parties or affiliates for marketing</b></li>
        </ul>
        <h3 style={H2}>What Lendo keeps</h3>
        <ul style="margin:0;padding-left:20px">
          <li>Phone number and the name you give</li>
          <li>Your listings, photos, rentals, ratings and messages</li>
          <li>Rough location (neighborhood) to show nearby items; item pins on the map are shifted, never your exact address</li>
          <li>A log of account and rental activity, for safety, support and fixing problems</li>
        </ul>
        <h3 style={H2}>Who else sees it</h3>
        <ul style="margin:0;padding-left:20px">
          <li>The other person in a rental sees your first name, rating and pickup details for that rental</li>
          <li>Cards and payouts are handled by Stripe; Lendo never stores card numbers</li>
          <li>Service providers that run Lendo (hosting, text delivery, payments, maps) get only what they need to do that job</li>
          <li>Lendo does not sell personal information</li>
          <li>Information may be shared if required by law or to stop fraud or harm</li>
        </ul>
        <h3 style={H2}>Your choices</h3>
        <ul style="margin:0;padding-left:20px">
          <li>Reply STOP to stop texts; turn search alerts off at <a href="/alerts">lendo.co/alerts</a></li>
          <li>To delete your account or get a copy of your data, text Lendo{nice ? <> at <a href={'sms:+1' + num}>{nice}</a></> : null}</li>
        </ul>
        <h3 style={H2}>Contact</h3>
        <p style="margin:0">Text Lendo{nice ? <> at <a href={'sms:+1' + num}>{nice}</a></> : null} or reply HELP to any Lendo text</p>
      </section>
    </Layout>
  );
});

// ---------- SMS opt-in (documentation for carriers / Twilio review) ----------
browse.get('/sms', (c) => {
  const u = c.get('user');
  const H2 = 'font-size:20px;font-weight:900;letter-spacing:-.02em;margin:18px 0 6px';
  const num = (c.env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10);
  const nice = num ? `(${num.slice(0, 3)}) ${num.slice(3, 6)}-${num.slice(6)}` : 'Lendo';
  const UL = 'margin:0;padding-left:20px';
  return c.html(
    <Layout title="Lendo texts: how to opt in" user={u} promo={false}>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5">
        <h2 style="font-size:26px;font-weight:900;letter-spacing:-.02em;margin:0 0 4px">Lendo texts: how to opt in</h2>
        <p class="hint" style="margin:0">Lendo · lendo.co · neighbor-to-neighbor rentals</p>
        <p style="margin:12px 0 0">Lendo texts login codes people request, and, only to people who opt in, rental requests (reply YES or NO), pickup and return updates, payment notices, and search alerts they turn on. Rental texts are optional and never required to use Lendo. People opt in one of two ways</p>
        <h3 style={H2}>1. On lendo.co (optional checkbox)</h3>
        <ul style={UL}>
          <li>At <a href="/login?code=1">lendo.co/login</a> (“Another way”), a person types their mobile number to get a one-time login code they asked for</li>
          <li>Under the number is a separate checkbox, <b>unchecked by default</b>: “Text me Lendo rental updates (optional) · Lendo texts rental requests, YES/NO, pickup and return updates · msg frequency varies · msg &amp; data rates may apply · reply STOP to opt out, HELP for help · Terms · Privacy”</li>
          <li>Checking it is not required. People who leave it unchecked can still log in, list, rent and use every feature; their updates come by email and on lendo.co, and Lendo texts them only the login codes they request</li>
          <li>Each opt-in is recorded with the time, method and device</li>
        </ul>
        <img src="/optin-login.png" alt="lendo.co/login: texting terms above the Text Lendo QR code, then the phone number field with an unchecked optional checkbox for rental update texts and the Text me a code button" style="display:block;width:100%;max-width:320px;margin:12px 0;border:3px solid #1E3A2B;border-radius:18px" />
        <h3 style={H2}>2. By texting Lendo first</h3>
        <ul style={UL}>
          <li>A person texts Lendo first: by SMS at (859) 695-3636 (Lendo’s SMS line), or by iMessage at {nice} — for example from a sign, a friend’s link, or the “Text OK to Lendo” button on lendo.co/login</li>
          <li>Lendo replies with what the texts cover, msg &amp; data rates, and how to opt out</li>
          <li>Texting START or UNSTOP opts back in. Reply: “Lendo: you're opted in to rental texts (logins, rental updates, alerts you turn on). Msg frequency varies. Msg &amp; data rates may apply. Reply HELP for help, STOP to opt out”</li>
        </ul>
        <h3 style={H2}>Opting out</h3>
        <ul style={UL}>
          <li>Reply STOP, UNSUBSCRIBE or CANCEL anytime. Reply: “Lendo: you're unsubscribed and won't get more texts. Reply START to resubscribe”</li>
          <li>Reply HELP for help</li>
        </ul>
        <p style="margin:14px 0 0"><b>We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes.</b> <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a></p>
      </section>
    </Layout>
  );
});

// ---------- Promo details (Scott, 12/16: the promo card's "How it works" link lands here; a basic page for now, to be worked on) ----------
browse.get('/promo', async (c) => {
  const u = c.get('user');
  const UL = 'margin:0;padding-left:20px;font-size:17px;font-weight:700;line-height:1.5';
  return c.html(
    <Layout title="List 10, get $10" user={u} promo={false}>
      <section class="sec" style="border-bottom:0">
        <h2 style="font-size:30px;font-weight:900;letter-spacing:-.02em;margin:0 0 12px">List 10, get $10</h2>
        <ul style={UL}>
          <li>List 10 things you own</li>
          <li>A 2-min FaceTime to check the items</li>
          <li>$10 paid out by Stripe</li>
          <li>For the first 10,000 NYC items</li>
        </ul>
        <a class="btn pri full" href="/list" style="margin-top:18px">LIST SOMETHING</a>
      </section>
    </Layout>
  );
});

// ---------- Terms of Service (basic; full version later) ----------
browse.get('/terms', async (c) => {
  const cap = await guaranteeCap(c.env);
  const u = c.get('user');
  const H2 = 'font-size:20px;font-weight:900;letter-spacing:-.02em;margin:18px 0 6px';
  const num = (c.env.LENDO_NUMBER || '').replace(/\D/g, '').slice(-10);
  const nice = num ? `(${num.slice(0, 3)}) ${num.slice(3, 6)}-${num.slice(6)}` : '';
  const UL = 'margin:0;padding-left:20px';
  return c.html(
    <Layout title="Terms of Service" user={u} promo={false}>
      <section class="sec" style="border-bottom:0;font-size:15px;line-height:1.5">
        <h2 style="font-size:26px;font-weight:900;letter-spacing:-.02em;margin:0 0 4px">Terms of Service</h2>
        <p class="hint" style="margin:0">Lendo · lendo.co · updated Nov 18, 2026</p>
        <p style="margin:12px 0 0">These Terms of Service cover use of Lendo (lendo.co), where neighbors list things (owners) and rent them (customers). Using Lendo means agreeing to these terms and the <a href="/privacy">Privacy Policy</a></p>
        <h3 style={H2}>SMS Terms</h3>
        <ul style={UL}>
          <li>Program: Lendo rental texts</li>
          <li>Lendo texts people who enter their phone number on lendo.co or text Lendo first</li>
          <li>Texts cover login codes and links, rental requests (reply YES or NO), pickup and return updates, payment notices, and search alerts you turn on</li>
          <li>Message frequency varies</li>
          <li><b>Message and data rates may apply</b></li>
          <li>Reply <b>STOP</b> to opt out anytime · reply <b>HELP</b> for help</li>
          <li>Carriers are not liable for delayed or undelivered messages</li>
          <li>Help: text Lendo{nice ? <> at <a href={'sms:+1' + num}>{nice}</a></> : null}</li>
        </ul>
        <h3 style={H2}>Rentals</h3>
        <ul style={UL}>
          <li>Owners set prices and dates and must own what they list; customers pay the rent plus state and local tax</li>
          <li>Pickup: both people agree on a time and place and are on time. Owners hand items over clean, charged and ready to use. A customer who doesn’t show up for an agreed pickup isn’t refunded; if the owner doesn’t show up, the customer gets a full refund</li>
          <li>Lendo charges owners a 15% fee out of the rent</li>
          <li>Cards are held when a rental is requested, charged when the owner says YES, and released on NO or expiry</li>
          <li>Every rental has a deposit: a hold on the customer’s card for the item’s value (like a hotel check-in, not a charge), placed at pickup and released after return. It covers damage, missing parts, a late return (one day’s rent at the item’s daily price per started late day) and an item that isn’t returned. Lendo’s AI sets the value</li>
          <li>If an owner reports a problem (damage, missing parts, returned late, not returned), the owner and customer each give statements and photos, and Lendo’s AI decides what the customer owes, up to the hold. Either side can ask for one second look. After that the decision is final for both, and the amount is charged from the hold</li>
          <li>Money from a decision is released to the owner after a short video call with Lendo</li>
          <li>If a customer’s card company reverses a charge the AI decided, Lendo still pays the owner that amount, up to {money(cap)}, when the hold was on the card at handover</li>
          <li>A hold over $500 needs two or more photos of the owner’s own item; until then the hold is $500. A hold over $500 also needs a handover photo</li>
          <li>Return items on time and in the same condition</li>
        </ul>
        <h3 style={H2}>Rules</h3>
        <ul style={UL}>
          <li>No illegal, unsafe, stolen or recalled items</li>
          <li>Be honest in listings, messages and ratings</li>
          <li>Lendo can remove listings or accounts that break these rules</li>
          <li>Lendo connects neighbors; owners and customers are responsible for the items and their use</li>
        </ul>
        <h3 style={H2}>Contact</h3>
        <p style="margin:0">Text Lendo{nice ? <> at <a href={'sms:+1' + num}>{nice}</a></> : null} or reply HELP to any Lendo text</p>
      </section>
    </Layout>
  );
});

// ---------- Photos (R2) ----------
// /c/<key>: the item photo as a cut-out (background removed). Every item picture on the site uses this, never /p/
browse.get('/c/:key{.+}', (c) => {
  const key = c.req.param('key'), sz = Math.min(800, Math.max(64, Number(c.req.query('s')) || 400));
  if (key.startsWith('rentals/')) return c.notFound();
  return new Response(null, { status: 302, headers: { location: cutoutUrl(c.env, key, sz, sz), 'cache-control': 'public, max-age=86400' } });
});
browse.get('/p/:key{.+}', async (c) => {
  const key = c.req.param('key');
  if (key.startsWith('backups/')) return c.notFound(); // data backups live in the same bucket, never served
  // rental files (pickup/return photos, signed promise) only for the two people in that rental
  const rm = key.match(/^rentals\/([^/]+)\//);
  if (rm) { const u = c.get('user'); const r = u ? await c.env.DB.prepare('SELECT owner_id, renter_id FROM rentals WHERE id = ?').bind(rm[1]).first<{ owner_id: string; renter_id: string }>() : null; if (!r || (r.owner_id !== u!.id && r.renter_id !== u!.id)) return c.notFound(); }
  const obj = await c.env.PHOTOS.get(key);
  if (!obj) return c.notFound();
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set('etag', obj.httpEtag);
  h.set('cache-control', rm ? 'private, max-age=3600' : 'public, max-age=31536000, immutable');
  return new Response(obj.body, { headers: h });
});
