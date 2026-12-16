// Removing the fake Iowa City data: fake rows and everything pointing at them go, real people and the events log stay
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { purgeDemo } from '../src/lib/purge-demo';

const E = env as any, now = Date.now();
const run = (sql: string, ...b: unknown[]) => E.DB.prepare(sql).bind(...b).run();
const count = async (sql: string, ...b: unknown[]) => ((await E.DB.prepare(sql).bind(...b).first()) as any).n as number;

async function seed() {
  await run(`INSERT INTO users (id, phone, name, created_at, demo) VALUES ('u_demo0001', '+13195551001', 'Maya A.', ?, 1), ('u_demo0002', '+13195551002', 'Theo B.', ?, 1), ('u_real1', '+19175550001', 'Real P.', ?, 0)`, now, now, now);
  await run(`INSERT INTO listings (id, owner_id, name, price_cents, created_at, demo) VALUES ('l_demo0001', 'u_demo0001', 'Drill', 1200, ?, 1), ('l_real1', 'u_real1', 'Ladder', 900, ?, 0)`, now, now);
  await run(`INSERT INTO photos (id, listing_id, r2_key, pos) VALUES ('p_d', 'l_demo0001', 'l_demo0001/a.jpg', 0), ('p_r', 'l_real1', 'l_real1/a.jpg', 0)`);
  await run(`INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, status, created_at, updated_at) VALUES ('r_demo0001', 'l_demo0001', 'u_demo0001', 'u_demo0002', '2026-10-01', '2026-10-02', 2, 2400, 360, 2400, 'returned', ?, ?)`, now, now);
  await run(`INSERT INTO messages (id, rental_id, sender_id, body, created_at) VALUES ('m_d', 'r_demo0001', 'u_demo0002', 'thanks', ?)`, now);
  await run(`INSERT INTO saved (user_id, listing_id, created_at) VALUES ('u_real1', 'l_demo0001', ?), ('u_real1', 'l_real1', ?)`, now, now);
  await run(`INSERT INTO events (at, kind, listing_id) VALUES (?, 'listing.created', 'l_demo0001')`, now);
}

describe('purge demo', () => {
  it('removes only the fake rows, keeps real ones and the log', async () => {
    await seed();
    const out = await purgeDemo(E);
    expect(out).toMatch(/^removed .* backup backups\/demo-iowa-city-/);
    const saved = JSON.parse(await (await E.PHOTOS.get(out.split(' backup ')[1])).text());
    expect(saved.listings.map((l: any) => l.id)).toEqual(['l_demo0001']);
    expect(await count(`SELECT COUNT(*) n FROM users WHERE demo = 1`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM listings WHERE id = 'l_demo0001'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM rentals WHERE id = 'r_demo0001'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM messages WHERE id = 'm_d'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM photos WHERE id = 'p_d'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM saved WHERE listing_id = 'l_demo0001'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) n FROM users WHERE id = 'u_real1'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) n FROM listings WHERE id = 'l_real1'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) n FROM photos WHERE id = 'p_r'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) n FROM saved WHERE listing_id = 'l_real1'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) n FROM events WHERE listing_id = 'l_demo0001'`)).toBe(1);
    expect(await purgeDemo(E, { backup: false })).toBe('nothing to remove');
  });

  it('stops without deleting when a real person is in a fake rental', async () => {
    await run(`INSERT INTO users (id, phone, created_at, demo) VALUES ('u_demo0009', '+13195551009', ?, 1), ('u_real2', '+19175550002', ?, 0)`, now, now);
    await run(`INSERT INTO listings (id, owner_id, name, price_cents, created_at, demo) VALUES ('l_demo0009', 'u_demo0009', 'Tent', 1500, ?, 1)`, now);
    await run(`INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, status, created_at, updated_at) VALUES ('r_mix', 'l_demo0009', 'u_demo0009', 'u_real2', '2026-10-01', '2026-10-02', 2, 3000, 450, 3000, 'returned', ?, ?)`, now, now);
    expect(await purgeDemo(E, { backup: false })).toMatch(/^stopped/);
    expect(await count(`SELECT COUNT(*) n FROM listings WHERE id = 'l_demo0009'`)).toBe(1);
  });
});
