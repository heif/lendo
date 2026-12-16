// "Add Lendo to contacts" card (Scott 12/16): only a signed-in iPhone that hasn't tapped it or closed it sees it
import { describe, expect, it } from 'vitest';
import { env, exports } from 'cloudflare:workers';

const E = env as any, app = (exports as any).default;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const home = async (cookie: string, ua: string) => (await app.fetch(new Request('https://lendo.co/', { headers: { cookie, 'user-agent': ua } }))).text();

describe('add-contact card on the map page', () => {
  it('shows for a signed-in iPhone only, and stays hidden once closed', async () => {
    const t = Date.now();
    await E.DB.prepare(`INSERT INTO users (id, phone, name, created_at) VALUES ('u_ac','+19175550177','Ada Contact',?)`).bind(t).run();
    await E.DB.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES ('s_ac','u_ac',?)`).bind(t + 86400e3).run();
    const has = (h: string) => h.includes('id="addc"');
    const shown = await home('lendo_s=s_ac', IPHONE);
    expect(has(shown)).toBe(true);
    expect(shown).toContain('href="/lendo.vcf"');
    expect(has(await home('', IPHONE))).toBe(false); /* logged out */
    expect(has(await home('lendo_s=s_ac; lc=1', IPHONE))).toBe(false); /* closed or tapped */
    expect(has(await home('lendo_s=s_ac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'))).toBe(false); /* computer */
    expect(has(await home('lendo_s=s_ac', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)'))).toBe(false); /* Android */
  });
});
