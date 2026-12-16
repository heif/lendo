// Removes the fake Iowa City showcase data (users.demo = 1, their listings, past rentals and every row that points at them).
// Heif, 12/16: "Kill the Iowa City data now." Real people and their rows are never touched; the events log is never deleted.
// Everything removed is first saved as JSON in R2 (backups/…, never served by /p/). One D1 batch = all or nothing.
import type { Env } from './env';

const U = `SELECT id FROM users WHERE demo = 1`;
const L = `SELECT id FROM listings WHERE demo = 1 OR owner_id IN (${U})`;
const R = `SELECT id FROM rentals WHERE listing_id IN (${L}) OR owner_id IN (${U}) OR renter_id IN (${U})`;
const C = `SELECT id FROM claims WHERE rental_id IN (${R})`;
const PEOPLE = ['user_id', 'owner_id', 'renter_id', 'customer_id', 'sender_id', 'reporter_id'];
const CORE = ['claims', 'rentals', 'listings', 'users']; // deleted last, children before parents
const KEEP = new Set(['events', 'settings', 'd1_migrations', 'hoods']);

function whereFor(cols: string[]): string | null {
  const w: string[] = [];
  for (const k of cols) {
    if (PEOPLE.includes(k)) w.push(`${k} IN (${U})`);
    else if (k === 'listing_id') w.push(`listing_id IN (${L})`);
    else if (k === 'rental_id') w.push(`rental_id IN (${R})`);
    else if (k === 'claim_id') w.push(`claim_id IN (${C})`);
    else if (k === 'target_id') w.push(`(target_id IN (${U}) OR target_id IN (${L}) OR target_id IN (${R}))`);
  }
  return w.length ? w.join(' OR ') : null;
}

export async function purgeDemo(env: Env, opts: { backup?: boolean } = {}): Promise<string> {
  const db = env.DB;
  // safety: the fake rows are recognisable by id and phone; anything else marked demo stops the whole job
  const bad = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM users WHERE demo = 1 AND (id NOT LIKE 'u_demo%' OR phone NOT LIKE '+1319555%')) bu,
      (SELECT COUNT(*) FROM listings WHERE id IN (${L}) AND id NOT LIKE 'l_demo%') bl,
      (SELECT COUNT(*) FROM rentals WHERE id IN (${R}) AND (owner_id NOT IN (${U}) OR renter_id NOT IN (${U}))) br`).first<{ bu: number; bl: number; br: number }>();
  if (!bad || bad.bu || bad.bl || bad.br) return `stopped: not all fake (users ${bad?.bu}, listings ${bad?.bl}, rentals with a real person ${bad?.br})`;

  const tables = (await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`).all<{ name: string }>()).results.map(t => t.name);
  const plan: { table: string; where: string }[] = [];
  for (const t of tables) {
    if (KEEP.has(t) || CORE.includes(t)) continue;
    const cols = (await db.prepare(`PRAGMA table_info("${t}")`).all<{ name: string }>()).results.map(c => c.name);
    const w = whereFor(cols);
    if (w) plan.push({ table: t, where: w });
  }
  const coreWhere: Record<string, string> = { claims: `id IN (${C})`, rentals: `id IN (${R})`, listings: `id IN (${L})`, users: `id IN (${U})` };
  for (const t of CORE) if (tables.includes(t)) plan.push({ table: t, where: coreWhere[t] });

  const saved: Record<string, unknown[]> = {}, counts: string[] = [];
  for (const p of plan) {
    const rows = (await db.prepare(`SELECT * FROM "${p.table}" WHERE ${p.where}`).all()).results;
    if (rows.length) { saved[p.table] = rows; counts.push(`${p.table} ${rows.length}`); }
  }
  if (!counts.length) return 'nothing to remove';
  let key = '';
  if (opts.backup !== false) {
    key = `backups/demo-iowa-city-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    await env.PHOTOS.put(key, JSON.stringify(saved), { httpMetadata: { contentType: 'application/json' } });
  }
  await db.batch([
    ...plan.filter(p => saved[p.table]).map(p => db.prepare(`DELETE FROM "${p.table}" WHERE ${p.where}`)),
    db.prepare(`DELETE FROM settings WHERE key = 'demo_land_cursor'`),
  ]);
  return `removed ${counts.join(', ')}${key ? ' · backup ' + key : ''}`;
}
