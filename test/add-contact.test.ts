// "Add Lendo to contacts" card (Scott 12/16): only a signed-in iPhone with a rental or a posted item, that hasn't tapped it or closed it, sees it
import { describe, expect, it } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const E = env as any, app = (exports as any).default;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const home = async (cookie: string, ua: string) => (await app.fetch(new Request('https://lendo.co/', { headers: { cookie, 'user-agent': ua } }))).text();

describe('add-contact card on the map page', () => {
  it('shows for a signed-in iPhone with a posted item or a rental, and stays hidden once closed', async () => {
    const t = Date.now();
    await E.DB.prepare(`INSERT INTO users (id, phone, name, created_at) VALUES ('u_ac','+19175550177','Ada Contact',?)`).bind(t).run();
    await E.DB.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES ('s_ac','u_ac',?)`).bind(t + 86400e3).run();
    const has = (h: string) => h.includes('id="addc"');
    expect(has(await home('lendo_s=s_ac', IPHONE))).toBe(false); /* just signed up: nothing posted, no rental */
    await E.DB.prepare(`INSERT INTO listings (id, owner_id, name, price_cents, created_at) VALUES ('l_ac','u_ac','Drill',1000,?)`).bind(t).run();
    const shown = await home('lendo_s=s_ac', IPHONE);
    expect(has(shown)).toBe(true);
    expect(shown).toContain('href="/lendo.vcf"');
    expect(has(await home('', IPHONE))).toBe(false); /* logged out */
    expect(has(await home('lendo_s=s_ac; lc=1', IPHONE))).toBe(false); /* closed or tapped */
    expect(has(await home('lendo_s=s_ac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'))).toBe(false); /* computer */
    expect(has(await home('lendo_s=s_ac', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)'))).toBe(false); /* Android */
    /* a customer with a rental and nothing posted sees it too */
    await E.DB.prepare(`INSERT INTO users (id, phone, name, created_at) VALUES ('u_ac2','+19175550178','Cal Customer',?)`).bind(t).run();
    await E.DB.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES ('s_ac2','u_ac2',?)`).bind(t + 86400e3).run();
    expect(has(await home('lendo_s=s_ac2', IPHONE))).toBe(false);
    await E.DB.prepare(`INSERT INTO rentals (id, listing_id, owner_id, renter_id, start_day, end_day, days, rent_cents, fee_cents, total_cents, status, created_at, updated_at) VALUES ('r_ac','l_ac','u_ac','u_ac2','2026-12-20','2026-12-21',2,2000,300,2178,'held',?,?)`).bind(t, t).run();
    expect(has(await home('lendo_s=s_ac2', IPHONE))).toBe(true);
  });
});
