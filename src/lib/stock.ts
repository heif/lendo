// Standard product photos for the "Which one exactly?" step: which search results to show, and in what order.
// Simple product shots first (Scott, 12/5): the item alone on a plain background. No people, no lifestyle scenes, no video stills.
// Two passes: (1) cheap scoring on where the picture comes from, its shape and its words; (2) a quick AI look at the top few
// thumbnails, which is the only way to actually see a person in the frame. The AI look is best-effort: slow or down → pass 1's order stands.
import type { Env } from './env';
import { b64, claude, jsonIn, mimeOf } from './value';

export type StockHit = { src: string; thumb: string; s: number };
export const STOCK_MODEL = 'claude-haiku-5-5';

/* best first: store / maker product shots (clean, square-ish), never social or stock-art sites */
const GOOD = /(apple|amazon|bestbuy|target|walmart|bhphotovideo|adorama|homedepot|lowes|rei|dickssportinggoods|costco|crutchfield|sony|bose|samsung|dewalt|milwaukeetool|makitatools|ryobitools|kitchenaid|breville|delonghi|ninjakitchen|uppababy|bugaboo|nintendo|playstation|xbox|canon|nikon|fujifilm|jbl|logitech|dell|lenovo|hp|microsoft|garmin|dyson|sharkclean|wayfair|ikea|patagonia|thenorthface|backcountry|evo|zappos|staples|officedepot|newegg|ebayimg|shopify|cdn\.shopify)\./i;
const BAD = /(pinterest|pinimg|reddit|redd\.it|etsy|facebook|instagram|tiktok|shutterstock|istockphoto|gettyimages|alamy|dreamstime|depositphotos|freepik|vecteezy|youtube|ytimg|wikipedia)/i;
/* a frame from a video or a picture of the thing in use, going by its address or title */
const SCENE = /(video|vimeo|maxresdefault|hqdefault|sddefault|\/vi\/|thumbnail|poster\.|unboxing|review|how[- ]to|tutorial|set[- ]?up|lifestyle|in[- ]use|action[- ]shot|campsite|on[- ]model|wearing)/i;

export function scoreStock(x: any): number {
  const host = String(x.url || x.properties?.url || ''), words = [x.title, x.url, x.properties?.url, x.source].filter(Boolean).join(' ');
  const w = Number(x.properties?.width || x.thumbnail?.width || 0), h = Number(x.properties?.height || x.thumbnail?.height || 0);
  let sc = 0;
  if (GOOD.test(host)) sc += 3;
  if (BAD.test(host)) sc -= 5;
  if (SCENE.test(words)) sc -= 2.5;
  if (w && h) {
    const r = w / h;
    if (r > 0.7 && r < 1.45) sc += 1.5; else if (r > 2 || r < 0.5) sc -= 1;
    else if (r >= 1.6 && r <= 1.95) sc -= 2; /* 16:9-ish: the shape of a video still or a banner, not a product shot */
    if (Math.min(w, h) >= 500) sc += 0.5;
  }
  return sc;
}

/* pass 1: usable results, best first. Keeps more than are shown so the AI look has spares to promote */
export function rankStock(results: any[], keep = 8): StockHit[] {
  return (results || []).map((x: any, i: number) => ({ src: x.properties?.url as string, thumb: x.thumbnail?.src as string, s: scoreStock(x) - i * 0.15 }))
    .filter(x => /^https:\/\//.test(x.src || '') && !!x.thumb && x.s > -3).sort((a, b) => b.s - a.s).slice(0, keep);
}

/* pass 2 result → final order: the simple product shots first (in pass-1 order), then the rest */
export function cleanFirst(hits: StockHit[], clean: number[] | null, show = 4): StockHit[] {
  if (!clean) return hits.slice(0, show);
  const ok = new Set(clean.filter(i => Number.isInteger(i) && i >= 0 && i < hits.length));
  return [...hits.filter((_h, i) => ok.has(i)), ...hits.filter((_h, i) => !ok.has(i))].slice(0, show);
}

/* which of these thumbnails are simple product shots? Indexes into `hits`, or null when the AI can't say in time */
export async function lookClean(env: Env, hits: StockHit[], look = 6, timeoutMs = 4500): Promise<number[] | null> {
  if (!env.ANTHROPIC_API_KEY || hits.length < 2) return null;
  try {
    const until = Date.now() + timeoutMs;
    const got = await Promise.all(hits.slice(0, look).map(async (h, i) => {
      try { const r = await fetch(h.thumb, { signal: AbortSignal.timeout(1800) }); if (!r.ok) return null; const buf = await r.arrayBuffer(); if (buf.byteLength < 200 || buf.byteLength > 600_000) return null; return { i, buf }; } catch { return null; }
    }));
    const seen = got.filter(Boolean) as { i: number; buf: ArrayBuffer }[]; if (seen.length < 2) return null;
    const content: any[] = [];
    for (const g of seen) content.push({ type: 'text', text: `Photo ${g.i}:` }, { type: 'image', source: { type: 'base64', media_type: mimeOf(g.buf), data: b64(g.buf) } });
    content.push({ type: 'text', text: 'Which photos are simple product shots? Reply with JSON only: {"clean":[photo numbers]}' });
    const out = await claude(env, STOCK_MODEL, `You sort product search results for a rental site. A simple product shot shows the item by itself on a plain or studio background, the way a store's main product picture does.
NOT a simple product shot: any person, hand or body part in the frame; the item in use or in a scene (a campsite, a room, a street, a lawn); a frame from a video; overlaid captions, logos or text banners; a collage, a size chart, a diagram, packaging only, or a close-up of one part.
When unsure, leave it out.`, content, 60, Math.max(1500, until - Date.now()));
    const j = out ? jsonIn(out) : null; if (!j || !Array.isArray(j.clean)) return null;
    const shown = new Set(seen.map(g => g.i));
    return j.clean.map((n: any) => Number(n)).filter((n: number) => shown.has(n));
  } catch { return null; }
}
