// Listing flow (12/5): the welcome text waits for the first posted item, and a neighborhood-only spot never moves a saved home
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { welcomePosted } from '../src/lib/create-listing';
import { setUserHood } from '../src/lib/where';
import { fuzz, HOOD_FUZZ } from '../src/lib/util';
import { logEvent } from '../src/lib/log';
import { pairedReply } from '../src/routes/webhooks';

const E = env as any;
let n = 0;
async function user(over: Record<string, unknown> = {}) {
  const id = 'u_lf' + (++n);
  const u = { id, phone: '+1917556' + String(1000 + n), created_at: Date.now(), ...over };
  const ks = Object.keys(u);
  await E.DB.prepare(`INSERT INTO users (${ks.join(',')}) VALUES (${ks.map(() => '?').join(',')})`).bind(...Object.values(u)).run();
  return (await E.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()) as any;
}
const count = async (kind: string, uid: string) => (await E.DB.prepare('SELECT COUNT(*) n FROM events WHERE kind = ? AND user_id = ?').bind(kind, uid).first()).n as number;

describe('welcome after the first posted item', () => {
  it('nobody who signed up another way gets it', async () => {
    const u = await user();
    expect(await welcomePosted(E, u, 'Ninebot e-scooter', 'Chelsea')).toBe(false);
    expect(await count('signup.welcomed', u.id)).toBe(0);
  });
  it('someone who signed up mid-listing gets it once, however many items they post', async () => {
    const u = await user();
    await logEvent(E.DB, 'signup.welcome_due', { user: u.id });
    expect(await welcomePosted(E, u, 'Ninebot e-scooter', 'Chelsea')).toBe(true);
    expect(await welcomePosted(E, u, 'Folding table', 'Chelsea')).toBe(false);
    expect(await count('signup.welcomed', u.id)).toBe(1);
  });
});

describe('neighborhood only', () => {
  it('the same neighborhood as the saved home changes nothing', async () => {
    const u = await user({ hood: 'Chelsea', lat: 40.7465, lng: -74.0014, cross_streets: 'W 22nd St & 8th Ave' });
    const r = await setUserHood(E, u, ' chelsea ');
    expect(r).toEqual({ lat: 40.7465, lng: -74.0014, hood: 'Chelsea', same: true });
    const after = (await E.DB.prepare('SELECT cross_streets FROM users WHERE id = ?').bind(u.id).first()) as any;
    expect(after.cross_streets).toBe('W 22nd St & 8th Ave');
  });
  it('a one-letter answer is not a neighborhood', async () => { expect(await setUserHood(E, await user(), 'x')).toBeNull(); });
  it('the pin stays within the wide radius, and wider than the default', () => {
    let far = 0;
    for (let i = 0; i < 200; i++) { const [la] = fuzz(40.7465, -74.0014, HOOD_FUZZ); const d = Math.abs(la - 40.7465); expect(d).toBeLessThanOrEqual(HOOD_FUZZ); if (d > 0.0009) far++; }
    expect(far).toBeGreaterThan(0);
  });
});

describe('reply to a page\'s Text OK (12/16)', () => {
  it('iMessage: one plain instruction, no legal line', () => {
    expect(pairedReply(true, false, ' · LEGAL')).toBe('✓ Got it. Now go back to Safari');
    expect(pairedReply(false, false, ' · LEGAL')).toBe('✓ Welcome to Lendo. Now go back to Safari');
  });
  it('SMS line keeps the legal line', () => {
    expect(pairedReply(true, true, ' · LEGAL')).toBe('✓ Got it. Now go back to your browser · LEGAL');
  });
});
