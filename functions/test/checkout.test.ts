import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { wallClockToUtc } from '@lessonkaki/shared';
import { bookLesson, getAvailability } from '../src/booking';
import { Timestamp } from 'firebase-admin/firestore';
import { recordPayment } from '../src/money';
import { flagAbandonedCheckouts, handleHitPayWebhook, startCheckout, startInvoiceCheckout, validSignature, type HitPayClient, type PaymentRequest } from '../src/checkout';
import type { Actor } from '../src/db';
import { db, money, owner, sell, summary, withInvariant, type TestSchool } from './helpers';

const school = withInvariant();
const SALT = 'test-salt';
const sg = (date: string, time: string) => wallClockToUtc(date, time, 'Asia/Singapore');
const NOW = sg('2027-01-03', '09:00');

class FakeHitPay implements HitPayClient {
  requests: PaymentRequest[] = [];
  async createPaymentRequest(r: PaymentRequest) {
    this.requests.push(r);
    return { id: `req-${this.requests.length}`, url: `https://hitpay.example/checkout/${this.requests.length}` };
  }
}

async function setup(creditRequired?: 'newStudents' | 'all') {
  const t = await school();
  const host = `learn-${t.schoolId.replace(/_/g, '-')}.example.test`;
  await db.doc(`publicSchools/${host}`).set({ schoolId: t.schoolId, site: 'learn' });
  await db.doc(`schools/${t.schoolId}/packages/${t.pkg30}`).update({ sellsOnline: true });
  await db.doc(`schools/${t.schoolId}/students/${t.studentId}`).update({ email: 'stu@example.test' });
  await db.doc(`schools/${t.schoolId}/availability/${t.teacherId}`).set({
    weekly: [{ day: 'MO', start: '10:00', end: '12:00', inPerson: true, online: true }],
    minNoticeHours: 0,
    horizonDays: 14,
    subjectId: t.subjectId,
  });
  if (creditRequired) await db.doc(`schools/${t.schoolId}`).update({ booking: { creditRequired } });
  return { t, host };
}

const student = (t: TestSchool): Actor => ({ uid: 'stu-uid', role: 'student', studentId: t.studentId });
const body = (o: unknown) => Buffer.from(JSON.stringify(o));
const sign = (b: Buffer, salt = SALT) => createHmac('sha256', salt).update(b).digest('hex');

async function checkoutDone(t: TestSchool, host: string) {
  const client = new FakeHitPay();
  const { checkoutId, url } = await startCheckout(db, client, { schoolId: t.schoolId, packageId: t.pkg30, host }, student(t));
  return { checkoutId, url, client };
}

const completed = (t: TestSchool, checkoutId: string, amount = '300.00') =>
  body({ id: 'req-1', status: 'completed', amount, currency: 'SGD', reference_number: `${t.schoolId}.${checkoutId}`, payments: [{ id: 'pay-1', status: 'succeeded' }] });

describe('startCheckout', () => {
  it('creates a pending checkout and a HitPay request that returns to the booking page', async () => {
    const { t, host } = await setup();
    const { checkoutId, url, client } = await checkoutDone(t, host);
    expect(url).toBe('https://hitpay.example/checkout/1');
    expect(client.requests[0]).toMatchObject({
      amount: '300.00',
      currency: 'SGD',
      email: 'stu@example.test',
      referenceNumber: `${t.schoolId}.${checkoutId}`,
      redirectUrl: `https://${host}/book?checkout=${checkoutId}`,
    });
    const doc = (await db.doc(`schools/${t.schoolId}/checkouts/${checkoutId}`).get()).data()!;
    expect(doc).toMatchObject({ studentId: t.studentId, packageId: t.pkg30, amountCents: 30000, status: 'pending', hitpay: { requestId: 'req-1' } });
  });

  it('refuses packages not sold online, non-students, and schools without HitPay', async () => {
    const { t, host } = await setup();
    await expect(startCheckout(db, new FakeHitPay(), { schoolId: t.schoolId, packageId: t.pkg90, host }, student(t))).rejects.toThrow(/not sold online/);
    await expect(startCheckout(db, new FakeHitPay(), { schoolId: t.schoolId, packageId: t.pkg30, host }, { uid: 'o', role: 'owner' })).rejects.toThrow(/Only students/);
    await expect(startCheckout(db, null, { schoolId: t.schoolId, packageId: t.pkg30, host }, student(t))).rejects.toThrow(/not set up/);
  });
});

describe('hitpayWebhook', () => {
  it('on a signed completed payment: sells the package, records the payment, marks the checkout paid, once', async () => {
    const { t, host } = await setup();
    const { checkoutId } = await checkoutDone(t, host);
    const b = completed(t, checkoutId);
    const keys = { [t.schoolId]: { apiKey: 'k', salt: SALT } };
    // Retired while they were paying: they still get what they paid for.
    await db.doc(`schools/${t.schoolId}/packages/${t.pkg30}`).update({ active: false, sellsOnline: false });
    expect(await handleHitPayWebhook(db, keys, b, sign(b), NOW)).toBe('paid');
    const doc = (await db.doc(`schools/${t.schoolId}/checkouts/${checkoutId}`).get()).data()!;
    expect(doc.status).toBe('paid');
    const inv = (await db.doc(`schools/${t.schoolId}/invoices/${doc.invoiceId}`).get()).data()!;
    expect(inv).toMatchObject({ status: 'paid', paidCents: 30000, pendingCents: 0 });
    const payments = await db.collection(`schools/${t.schoolId}/payments`).where('invoiceId', '==', doc.invoiceId).get();
    expect(payments.docs.map((p) => p.get('method'))).toEqual(['card_hitpay']);
    expect(await summary(t)).toEqual({ sessionsAvailable: 4, sessionsOwed: 0 });
    // HitPay retries: nothing more happens.
    expect(await handleHitPayWebhook(db, keys, b, sign(b), NOW)).toBe('duplicate');
    expect(await summary(t)).toEqual({ sessionsAvailable: 4, sessionsOwed: 0 });
  });

  it('rejects bad signatures and ignores wrong amounts or unfinished payments', async () => {
    const { t, host } = await setup();
    const { checkoutId } = await checkoutDone(t, host);
    const keys = { [t.schoolId]: { apiKey: 'k', salt: SALT } };
    const b = completed(t, checkoutId);
    expect(await handleHitPayWebhook(db, keys, b, sign(b, 'wrong'), NOW)).toBe('badSignature');
    expect(await handleHitPayWebhook(db, keys, b, undefined, NOW)).toBe('badSignature');
    const pending = body({ id: 'req-1', status: 'pending', amount: '300.00', reference_number: `${t.schoolId}.${checkoutId}` });
    expect(await handleHitPayWebhook(db, keys, pending, sign(pending), NOW)).toBe('ignored');
    const failed = body({ id: 'req-1', status: 'failed', amount: '300.00', reference_number: `${t.schoolId}.${checkoutId}` });
    expect(await handleHitPayWebhook(db, keys, failed, sign(failed), NOW)).toBe('failed');
    expect((await db.doc(`schools/${t.schoolId}/checkouts/${checkoutId}`).get()).get('status')).toBe('failed');
    const alert = (await db.doc(`schools/${t.schoolId}/alerts/checkout_${checkoutId}_failed`).get()).data()!;
    expect(alert).toMatchObject({ type: 'payment.failed', category: 'paymentProblems', status: 'pending', data: { studentId: t.studentId, amountCents: 30000, checkoutId } });
    // A later successful payment for the same checkout still goes through.
    await db.doc(`schools/${t.schoolId}/checkouts/${checkoutId}`).update({ status: 'pending' });
    const cheap = completed(t, checkoutId, '3.00');
    expect(await handleHitPayWebhook(db, keys, cheap, sign(cheap), NOW)).toBe('ignored');
    expect(await summary(t)).toEqual({ sessionsAvailable: 0, sessionsOwed: 0 });
    expect(validSignature(Buffer.from('x'), sign(Buffer.from('x')), SALT)).toBe(true);
  });
});

describe('paying an existing invoice online', () => {
  async function owed(payInvoicesOnline = true) {
    const { t, host } = await setup();
    await db.doc(`schools/${t.schoolId}/public/profile`).set({ name: 'Test School', payInvoicesOnline });
    const { invoiceId } = await sell(t, t.pkg30, NOW);
    const pay = (amountCents: number, key: string) =>
      recordPayment(db, { schoolId: t.schoolId, invoiceId, amountCents, method: 'paynow', idempotencyKey: key }, owner, NOW);
    const client = new FakeHitPay();
    const start = (actor = student(t)) => startInvoiceCheckout(db, client, { schoolId: t.schoolId, invoiceId, host }, actor);
    const keys = { [t.schoolId]: { apiKey: 'k', salt: SALT } };
    const hook = (b: Buffer) => handleHitPayWebhook(db, keys, b, sign(b), NOW);
    const invoice = async () => (await db.doc(`schools/${t.schoolId}/invoices/${invoiceId}`).get()).data()!;
    return { t, host, invoiceId, pay, client, start, hook, invoice };
  }

  it('charges what is left after a deposit, records it once, and sells nothing again', async () => {
    const o = await owed();
    await o.pay(5000, 'deposit');
    const { checkoutId } = await o.start();
    expect(o.client.requests[0]).toMatchObject({
      amount: '250.00',
      referenceNumber: `${o.t.schoolId}.${checkoutId}`,
      redirectUrl: `https://${o.host}/payments/${o.invoiceId}?checkout=${checkoutId}`,
    });
    const b = completed(o.t, checkoutId, '250.00');
    expect(await o.hook(b)).toBe('paid');
    expect(await o.hook(b)).toBe('duplicate');
    expect(await o.invoice()).toMatchObject({ status: 'paid', paidCents: 30000, pendingCents: 0 });
    expect(await money(o.t)).toEqual({ outstandingCents: 0, moneyCreditCents: 0 });
    expect(await summary(o.t)).toEqual({ sessionsAvailable: 4, sessionsOwed: 0 });
    expect((await db.collection(`schools/${o.t.schoolId}/invoices`).get()).size).toBe(1);
    await expect(o.start()).rejects.toThrow(/nothing left to pay/);
  });

  it("refuses someone else's invoice, staff, and schools that have not switched it on", async () => {
    const o = await owed();
    await expect(o.start({ uid: 'x', role: 'student', studentId: 'someone-else' })).rejects.toThrow(/not found/i);
    await expect(o.start({ uid: 'o', role: 'owner' })).rejects.toThrow(/Only students/);
    const off = await owed(false);
    await expect(off.start()).rejects.toThrow(/cannot be paid online/);
    expect(o.client.requests.length + off.client.requests.length).toBe(0);
  });

  it('tells the owner when the invoice was settled while they were paying', async () => {
    const o = await owed();
    const { checkoutId } = await o.start();
    await o.pay(30000, 'offline');
    const b = completed(o.t, checkoutId);
    expect(await o.hook(b)).toBe('unmatched');
    expect(await o.hook(b)).toBe('duplicate');
    expect(await o.invoice()).toMatchObject({ status: 'paid', paidCents: 30000 });
    const alert = await db.doc(`schools/${o.t.schoolId}/alerts/checkout_${checkoutId}_unmatched`).get();
    expect(alert.data()).toMatchObject({ type: 'payment.unmatched', category: 'paymentProblems', data: { invoiceId: o.invoiceId, amountCents: 30000 } });
  });
});

describe('flagAbandonedCheckouts', () => {
  const at = (iso: string) => Timestamp.fromDate(new Date(iso));
  async function open(t: TestSchool, id: string, createdAt: string, status = 'pending', studentId: string | null = t.studentId) {
    await db.doc(`schools/${t.schoolId}/checkouts/${id}`).set({
      studentId, packageName: '12 Sessions (3 months)', amountCents: 75000, currency: 'SGD', status, provider: 'hitpay', createdAt: at(createdAt),
      ...(studentId ? {} : { kind: 'event', eventTitle: 'Masterclass', optionLabel: 'Both days', buyer: { name: 'Guest Person', email: 'g@example.test' } }),
    });
  }
  const alerts = async (t: TestSchool) => (await db.collection(`schools/${t.schoolId}/alerts`).get()).docs.filter((d) => d.get('type') === 'payment.abandoned');

  it('emails once per buyer for their latest unfinished attempt, after 30 minutes, never twice', async () => {
    const t = await school();
    await open(t, 'a1', '2027-01-03T09:40:00Z');
    await open(t, 'a2', '2027-01-03T09:44:00Z');
    await open(t, 'a3', '2027-01-03T10:00:00Z');
    expect(await flagAbandonedCheckouts(db, t.schoolId, new Date('2027-01-03T10:20:00Z'))).toBe(0); // still paying
    expect(await flagAbandonedCheckouts(db, t.schoolId, new Date('2027-01-03T10:31:00Z'))).toBe(1);
    const sent = await alerts(t);
    expect(sent.map((d) => d.id)).toEqual(['checkout_a3_abandoned']);
    expect(sent[0]!.data()).toMatchObject({ category: 'paymentProblems', data: { studentId: t.studentId, item: '12 Sessions (3 months)', amountCents: 75000 } });
    expect(await flagAbandonedCheckouts(db, t.schoolId, new Date('2027-01-03T11:00:00Z'))).toBe(0);
    // The checkout stays pending, so a late payment still completes.
    expect((await db.doc(`schools/${t.schoolId}/checkouts/a3`).get()).get('status')).toBe('pending');
  });

  it('stays quiet when they paid in the end, and covers guest event buyers', async () => {
    const t = await school();
    await open(t, 'b1', '2027-01-03T09:00:00Z');
    await open(t, 'b2', '2027-01-03T09:05:00Z', 'paid');
    await open(t, 'g1', '2027-01-03T09:00:00Z', 'pending', null);
    expect(await flagAbandonedCheckouts(db, t.schoolId, new Date('2027-01-03T10:00:00Z'))).toBe(1);
    const sent = await alerts(t);
    expect(sent.map((d) => d.id)).toEqual(['checkout_g1_abandoned']);
    expect(sent[0]!.get('data.item')).toBe('Masterclass (Both days)');
    expect((await db.doc(`schools/${t.schoolId}/checkouts/b1`).get()).get('abandonAlertedAt')).toBeTruthy();
  });

  it('ignores checkouts older than a day', async () => {
    const t = await school();
    await open(t, 'old', '2027-01-01T09:00:00Z');
    expect(await flagAbandonedCheckouts(db, t.schoolId, new Date('2027-01-03T10:00:00Z'))).toBe(0);
  });
});

describe('buy-first booking rule', () => {
  const book = (t: TestSchool) => bookLesson(db, { schoolId: t.schoolId, teacherId: t.teacherId, startAt: sg('2027-01-04', '10:00'), mode: 'inPerson' }, student(t), NOW);

  it("'newStudents': a new student with no sessions must buy first; a migrated one may still book", async () => {
    const { t } = await setup('newStudents');
    const avail = await getAvailability(db, { schoolId: t.schoolId }, student(t), NOW);
    expect(avail.credit).toEqual({ sessionsAvailable: 0, upcomingLessons: 0, mustBuy: true });
    await expect(book(t)).rejects.toThrow(/Buy a package first/);
    await db.doc(`schools/${t.schoolId}/students/${t.studentId}`).update({ legacyId: 'SYWH001' });
    await expect(book(t)).resolves.toMatchObject({ existing: false });
  });

  it("counts upcoming lessons against the sessions: one session, one booking", async () => {
    const { t } = await setup('all');
    await sell(t, t.pkg30); // 4 sessions
    await db.doc(`schools/${t.schoolId}/students/${t.studentId}`).update({ 'summary.sessionsAvailable': 1 }); // pretend 3 are used
    await expect(book(t)).resolves.toMatchObject({ existing: false });
    await expect(
      bookLesson(db, { schoolId: t.schoolId, teacherId: t.teacherId, startAt: sg('2027-01-04', '11:00'), mode: 'inPerson' }, student(t), NOW),
    ).rejects.toThrow(/Buy a package first/);
    await db.doc(`schools/${t.schoolId}/students/${t.studentId}`).update({ 'summary.sessionsAvailable': 4 }); // restore for the invariant check
  });

  it("'none' (the default) keeps booking on credit", async () => {
    const { t } = await setup();
    expect((await getAvailability(db, { schoolId: t.schoolId }, student(t), NOW)).credit?.mustBuy).toBe(false);
    await expect(book(t)).resolves.toMatchObject({ existing: false });
  });
});
