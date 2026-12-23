import { describe, expect, it } from 'vitest';
import { percentOff, saleEnded, type PackageSale } from './offers';

const sale: PackageSale = { usualPriceCents: 30000, until: '2026-12-25', extendDays: 31, terms: [] };

describe('offers', () => {
  it('runs through the end of the last day in the school zone', () => {
    expect(saleEnded(sale, 'Asia/Singapore', new Date('2026-12-25T15:59:59Z'))).toBe(false);
    expect(saleEnded(sale, 'Asia/Singapore', new Date('2026-12-25T16:00:00Z'))).toBe(true);
    expect(saleEnded({ ...sale, until: null }, 'Asia/Singapore', new Date('2030-01-01'))).toBe(false);
    expect(saleEnded(undefined, 'Asia/Singapore')).toBe(false);
  });
  it('works out the percentage, and nothing when it is not cheaper', () => {
    expect(percentOff(15000, sale)).toBe(50);
    expect(percentOff(30000, sale)).toBeNull();
    expect(percentOff(15000, null)).toBeNull();
  });
});
