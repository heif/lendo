// Listing-flow neighborhood (12/16 tester): a hood Lendo already knows is found without a geocoder
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { hoodByName, hoodSuggest } from '../src/lib/where';

describe('hoodByName', () => {
  it('finds known neighborhoods however they are typed', async () => {
    for (const t of ['Clinton Hill', 'clinton hill', ' CLINTON  HILL ', 'bed stuy', 'Bedstuy']) expect(await hoodByName(env as any, t)).not.toBeNull();
    const c = await hoodByName(env as any, 'Clinton Hill');
    expect(c!.lat).toBeCloseTo(40.69, 1); expect(c!.lng).toBeCloseTo(-73.97, 1);
  });
  it('returns null for unknown text', async () => {
    expect(await hoodByName(env as any, 'Zzyzx Flats')).toBeNull();
    expect(await hoodByName(env as any, 'ab')).toBeNull();
  });
});

describe('hoodSuggest', () => {
  it('suggests neighborhoods while typing', async () => {
    expect((await hoodSuggest(env as any, 'cli'))[0]).toBe('Clinton Hill');
    expect(await hoodSuggest(env as any, 'c')).toEqual([]);
    expect((await hoodSuggest(env as any, 'zzqx')).length).toBe(0);
  });
});
