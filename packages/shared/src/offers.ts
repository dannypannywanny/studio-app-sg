// Special offers: a package with a `sale` block (usual price, last day, small print, and an optional
// extension of what the student already has). `featured` puts it on the learn site's front page.
import { wallClockToUtc } from './dates';

export interface PackageSale {
  /** Shown struck through next to the price. */
  usualPriceCents: number | null;
  /** Last day it is sold online, a wall date in the school's zone (inclusive); null = no end. */
  until: string | null;
  /** Buying it extends the student's other unfinished packages by this many days, once each. */
  extendDays: number | null;
  /** Short lines shown on the buy page. */
  terms: string[];
}

export function saleEnded(sale: PackageSale | null | undefined, timeZone: string, at: Date = new Date()): boolean {
  if (!sale?.until) return false;
  return wallClockToUtc(sale.until, '00:00', timeZone).getTime() + 86_400_000 <= at.getTime();
}

/** Whole percent off the usual price, or null when there is nothing to show. */
export function percentOff(priceCents: number, sale: PackageSale | null | undefined): number | null {
  const usual = sale?.usualPriceCents;
  if (!usual || usual <= priceCents) return null;
  return Math.round((1 - priceCents / usual) * 100);
}
