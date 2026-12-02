import { describe, expect, it } from 'vitest';
import { quote, creditOk, taxRateFor, payoutOf } from '../src/lib/money';
import { rentFor, MIN_RENT_CENTS, hmacHex, timingSafeEq } from '../src/lib/util';
import { parseHM } from '../src/lib/rentals';
import { plainLink } from '../src/lib/blooio';

const env = { FEE_PCT: '15' } as any;

describe('what a rental costs', () => {
  it('fee is 15% of the rent only, never the tax; owner gets rent − fee', () => {
    const q = quote(env, 2000, 0, 0.08875);
    expect(q).toEqual({ rent: 2000, credit: 0, tax: 178, total: 2178, fee: 300, payout: 1700 });
  });
  it('credit comes off before tax; the fee and the owner\'s payout ignore the credit', () => {
    const q = quote(env, 2000, 500, 0.08875);
    expect(q.tax).toBe(133); expect(q.total).toBe(1633); expect(q.fee).toBe(300); expect(q.payout).toBe(1700);
  });
  it('credit never exceeds the rent', () => { const q = quote(env, 500, 1000, 0.07); expect(q.credit).toBe(500); expect(q.total).toBe(0); });
  it('free rental: no fee, no tax', () => { expect(quote(env, 0, 500, 0.08875)).toEqual({ rent: 0, credit: 0, tax: 0, total: 0, fee: 0, payout: 0 }); });
  it('every paid rental is at least $5; $0 stays free', () => {
    expect(MIN_RENT_CENTS).toBe(500);
    expect(rentFor(1, 100, null)).toBe(500); expect(rentFor(3, 100, null)).toBe(500); expect(rentFor(3, 1000, null)).toBe(3000); expect(rentFor(2, 0, null)).toBe(0);
  });
  it('weekly price caps a long rental', () => { expect(rentFor(6, 1000, 4000)).toBe(4000); expect(rentFor(9, 1000, 4000)).toBe(6000); });
  it('credit only on items $15/day or more', () => { expect(creditOk(1499)).toBe(false); expect(creditOk(1500)).toBe(true); });
  it('tax by place: NYC 8.875%, Iowa City 7%, elsewhere none', () => {
    expect(taxRateFor(40.73, -73.99)).toBe(0.08875); expect(taxRateFor(41.66, -91.53)).toBe(0.07); expect(taxRateFor(39.87, -104.97)).toBe(0); expect(taxRateFor(null, null)).toBe(0);
  });
  it('old rows without payout_cents pay the rent', () => { expect(payoutOf({ rent_cents: 900 })).toBe(900); expect(payoutOf({ rent_cents: 900, payout_cents: 765 })).toBe(765); });
});

describe('text rules', () => {
  it('pickup time: no am/pm means 1–9 PM, 10–11 AM', () => {
    expect(parseHM('6pm')).toBe('18:00'); expect(parseHM('6')).toBe('18:00'); expect(parseHM('10')).toBe('10:00'); expect(parseHM('11:30')).toBe('11:30');
    expect(parseHM('12am')).toBe('00:00'); expect(parseHM('12')).toBe('12:00'); expect(parseHM('9:15 a')).toBe('09:15');
    expect(parseHM('13')).toBeNull(); expect(parseHM('6:75')).toBeNull(); expect(parseHM('soon')).toBeNull();
  });
  it('a link that ends a text gets a period (no preview card); others are left alone', () => {
    expect(plainLink('Rate it: https://lendo.co/r/abc')).toBe('Rate it: https://lendo.co/r/abc.');
    expect(plainLink('see https://lendo.co/x now')).toBe('see https://lendo.co/x now');
    expect(plainLink('no link here')).toBe('no link here');
  });
  it('signature compare', async () => {
    const a = await hmacHex('k', 'body');
    expect(a).toMatch(/^[0-9a-f]{64}$/); expect(timingSafeEq(a, a)).toBe(true); expect(timingSafeEq(a, await hmacHex('k', 'body2'))).toBe(false); expect(timingSafeEq(a, a.slice(1))).toBe(false);
  });
});
