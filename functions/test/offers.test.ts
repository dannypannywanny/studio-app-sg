import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { NO_EXPIRY, wallClockToUtc } from '@lessonkaki/shared';
import { startCheckout, type HitPayClient } from '../src/checkout';
import { DAY, db, lot, sell, withInvariant, type TestSchool } from './helpers';

const school = withInvariant();
const client: HitPayClient = { createPaymentRequest: async () => ({ id: 'req', url: 'https://hitpay.example/1' }) };
const sg = (date: string, time: string) => wallClockToUtc(date, time, 'Asia/Singapore');
const OFFER = 'xmas';
const AT = sg('2026-12-24', '12:00');

async function setup() {
  const t = await school();
  await db.doc(`schools/${t.schoolId}/packages/${OFFER}`).set({
    name: 'Xmas Sale', sessions: 4, priceCents: 15000, kind: 'paid', active: true, sellsOnline: true, featured: true, validityDays: 31,
    sale: { usualPriceCents: 30000, until: '2026-12-25', extendDays: 31, terms: [] },
  });
  return t;
}
const until = async (t: TestSchool, id: string) => ((await lot(t, id)).validUntil as Timestamp).toMillis();

describe('special offers', () => {
  it('is sold online through the last day, then refused', async () => {
    const t = await setup();
    const host = `learn-${t.schoolId.replace(/_/g, '-')}.example.test`;
    await db.doc(`publicSchools/${host}`).set({ schoolId: t.schoolId, site: 'learn' });
    const go = (at: Date) =>
      startCheckout(db, client, { schoolId: t.schoolId, packageId: OFFER, host }, { uid: 'u', role: 'student', studentId: t.studentId }, at);
    const { checkoutId } = await go(sg('2026-12-25', '23:59'));
    expect((await db.doc(`schools/${t.schoolId}/checkouts/${checkoutId}`).get()).get('amountCents')).toBe(15000);
    await expect(go(sg('2026-12-26', '00:00'))).rejects.toThrow(/offer has ended/);
  });

  it('extends the existing package once, however many offers are bought, and never the offers themselves', async () => {
    const t = await setup();
    const old = await sell(t, t.pkg30, new Date(AT.getTime() - 10 * DAY));
    const before = await until(t, old.enrolmentId);
    const first = await sell(t, OFFER, AT);
    const second = await sell(t, OFFER, new Date(AT.getTime() + 60_000));
    expect(await until(t, old.enrolmentId)).toBe(before + 31 * DAY);
    expect(await until(t, first.enrolmentId)).toBe(AT.getTime() + 31 * DAY);
    expect(await until(t, second.enrolmentId)).toBe(AT.getTime() + 60_000 + 31 * DAY);
  });

  it('leaves expired and no-expiry packages, and ordinary sales, alone', async () => {
    const t = await setup();
    const lapsed = await sell(t, t.pkg30, new Date(AT.getTime() - 40 * DAY));
    const forever = await sell(t, t.pkgNoExpiry, AT);
    const lapsedUntil = await until(t, lapsed.enrolmentId);
    await sell(t, OFFER, AT);
    expect(await until(t, lapsed.enrolmentId)).toBe(lapsedUntil);
    expect(await until(t, forever.enrolmentId)).toBe(NO_EXPIRY.getTime());
    const kept = await sell(t, t.pkg90, AT);
    const keptUntil = await until(t, kept.enrolmentId);
    await sell(t, t.pkg30, AT);
    expect(await until(t, kept.enrolmentId)).toBe(keptUntil);
  });
});
