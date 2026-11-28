// Short item names for tight spots (Scott, 11/27): the map label ("Scott's Allen Bike Mount"), grid cards, tiles.
// Keep the brand when the full name has one, then the plain kind of thing; drop model numbers, sizes and filler.
// AI writes it in the background after listing / renaming (Haiku); until then `shortGuess` is used.
import type { Env, Listing } from './env';
import { claude } from './value';

const MAX = 24;
const FILLER = /\b(deluxe|premium|pro|plus|max|ultra|edition|series|model|new|version|heavy[- ]duty|professional|portable|compact|adjustable|universal|original|classic|standard|with|and|for|the|a|an|of|in|set|kit)\b/gi;

/** quick rule-based short name: first word (often the brand) + the last 1–2 words (the kind of thing) */
export function shortGuess(name: string): string {
  const n = (name || '').replace(/\s+(with|w\/|incl\.?|including)\s.*$/i, '').replace(/\([^)]*\)/g, ' ').replace(/[–—,|/].*$/, ' ').replace(/\s+/g, ' ').trim();
  if (n.length <= MAX) return n;
  const words = n.split(' ').filter(w => !/\d/.test(w) && !FILLER.test(w)).map(w => (FILLER.lastIndex = 0, w));
  if (!words.length) return n.slice(0, MAX - 1).trim() + '…';
  for (const k of [2, 1]) { const s = [words[0], ...words.slice(-k)].filter((w, i, a) => a.indexOf(w) === i).join(' '); if (s.length <= MAX) return s; }
  return words.slice(-1)[0].slice(0, MAX);
}

export const shortOf = (l: Pick<Listing, 'name'> & { short_name?: string | null }) => l.short_name || shortGuess(l.name);

const SYS = `You shorten item names for a neighborhood rental map. Reply with ONLY the short name, max ${MAX} characters.
Keep the brand if the name has one (e.g. Allen, DeWalt, KitchenAid, GoPro, Yeti). Then the plain kind of thing a neighbor would say.
Drop model numbers, sizes, counts, colors and marketing words, unless the model IS what people call it (e.g. "Vitamix", "GoPro Hero").
Examples: "Allen Sports Deluxe 3-Bike Trunk Mount Rack" → "Allen Bike Rack"; "DeWalt 20V MAX Cordless Drill/Driver Kit" → "DeWalt Drill"; "KitchenAid Artisan 5-Quart Stand Mixer, Empire Red" → "KitchenAid Mixer"; "Folding chair" → "Folding chair"`;

/** ask the AI for a short name and save it; never throws */
export async function ensureShort(env: Env, l: Pick<Listing, 'id' | 'name'>): Promise<string> {
  const guess = shortGuess(l.name);
  if (l.name.length <= MAX) { await env.DB.prepare('UPDATE listings SET short_name = ? WHERE id = ?').bind(l.name, l.id).run().catch(() => {}); return l.name; }
  try {
    const out = (await claude(env, 'claude-haiku-5-5', SYS, [{ type: 'text', text: l.name }], 30, 15000) || '').split('\n')[0].replace(/^["'“]|["'”.]$/g, '').trim();
    const s = out && out.length <= MAX + 4 ? out : guess;
    await env.DB.prepare('UPDATE listings SET short_name = ? WHERE id = ?').bind(s, l.id).run();
    return s;
  } catch { return guess; }
}

/** cron: fill short names for items that have none (20 per run) */
export async function shortDue(env: Env): Promise<number> {
  const rows = await env.DB.prepare(`SELECT id, name FROM listings WHERE short_name IS NULL AND status IN ('live','paused','review') LIMIT 20`).all<{ id: string; name: string }>().then(r => r.results).catch(() => []);
  for (const r of rows) await ensureShort(env, r);
  return rows.length;
}

/* what "ready" means for this item (Scott, 11/28): clean always; charged / fueled / pumped only where it applies. From the name + description, no AI */
export function careWords(l: { name: string; description?: string | null }): string[] {
  const t = (l.name + ' ' + (l.description || '')).toLowerCase(), w = ['clean'];
  if (/\b(gas|gasoline|2-stroke|4-stroke|generator|chainsaw|leaf blower|snow ?blower|lawn ?mower|pressure washer)\b/.test(t) && !/\b(electric|battery|cordless|corded)\b/.test(t)) w.push('fueled');
  else if (/\b(cordless|battery|batteries|rechargeable|charger|18v|20v|40v|drill|driver|multi-?tool|speaker|camera|gopro|drone|projector|laptop|tablet|ipad|headphones|e-?bike|e-?scooter|scooter|vacuum|roomba|power bank|walkie|gimbal|flashlight|lantern|console|switch|vr|quest|karaoke|microphone)\b/.test(t) && !/\bcorded\b/.test(t)) w.push('charged');
  if (/\b(bike|bicycle|e-?bike|stroller|wagon|wheelbarrow|hand truck|dolly|basketball|soccer ball|football|volleyball|paddle ?board|air mattress|inflatable)\b/.test(t)) w.push('pumped up');
  return w;
}
const join = (w: string[]) => w.length > 1 ? w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1] : w[0];
type CareL = { name: string; description?: string | null; care?: string | null };
/* the AI's words for this item when it has written them (listings.care), else the keyword version above */
const careOf = (l: CareL): { ready?: string; back?: string } => { try { return l.care ? JSON.parse(l.care) : {}; } catch { return {}; } };
export const readyLine = (l: CareL) => `have it ${careOf(l).ready || join([...careWords(l), 'ready to go'])}`;                         /* owner */
export const backLine = (l: CareL) => `bring it back ${careOf(l).back || join(careWords(l).filter(x => x !== 'pumped up'))}`;          /* customer */

const CARE_SYS = `For a neighborhood rental platform, say what "ready" means for ONE item, so the owner hands it over right and the customer returns it right.
Reply with exactly two lines, lowercase, no period, each max 60 characters:
READY: <finishes the sentence "have it ..." for the owner before pickup>
BACK: <finishes the sentence "bring it back ..." for the customer>
Always start with "clean". Add only what truly applies to THIS item: charged (battery-powered), fueled / with a full tank (gas), tires pumped (bikes, strollers), dry (tents, water gear), empty (vacuums, coolers), with its parts (charger, bits, case, cables) when the description names them. Nothing that doesn't apply: a ladder or a folding chair is just clean. Don't invent parts. End READY with "and ready to go".
Examples:
"Ryobi 18V cordless multi-tool, battery + charger" → READY: clean, charged, with the charger and ready to go / BACK: clean and charged, with the charger
"6 ft step ladder" → READY: clean and ready to go / BACK: clean
"Coleman 4-person tent" → READY: clean, dry, with all poles and stakes and ready to go / BACK: clean and dry, with all poles and stakes
"Gas pressure washer" → READY: clean, fueled and ready to go / BACK: clean, with the tank as full as you got it`;

/** ask the AI what "ready" means for this item and save it; never throws. Falls back to the keyword version until it's there */
export async function ensureCare(env: Env, l: { id: string; name: string; description?: string | null }): Promise<void> {
  try {
    const out = await claude(env, 'claude-haiku-5-5', CARE_SYS, [{ type: 'text', text: l.name + (l.description ? '\n' + l.description.slice(0, 400) : '') }], 80, 15000) || '';
    const pick = (k: string) => (out.match(new RegExp('^\\s*' + k + ':\\s*(.+)$', 'im'))?.[1] || '').replace(/["“”.]+$/g, '').trim().toLowerCase();
    const ready = pick('READY'), back = pick('BACK');
    const ok = (x: string) => x.startsWith('clean') && x.length <= 70 && !/[<>{}\n]|https?:/.test(x);
    const v = ok(ready) && ok(back) ? JSON.stringify({ ready, back }) : '{}'; /* '{}' = asked, nothing usable: keyword version stays, no retry loop */
    await env.DB.prepare('UPDATE listings SET care = ? WHERE id = ?').bind(v, l.id).run();
  } catch { /* cron retries */ }
}
/** cron: items with no care line yet (10 per run) */
export async function careDue(env: Env): Promise<number> {
  const rows = await env.DB.prepare(`SELECT id, name, description FROM listings WHERE care IS NULL AND status IN ('live','paused','review') LIMIT 10`).all<{ id: string; name: string; description: string | null }>().then(r => r.results).catch(() => []);
  for (const r of rows) await ensureCare(env, r);
  return rows.length;
}
