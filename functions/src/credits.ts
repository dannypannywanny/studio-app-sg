// Package sales: invoice + lot + grant, then settle the oldest owed lessons onto the new lot.
// Credit writes go through CreditTx (creditTx.ts); attendance lives in attendance.ts.
import { applyTax, resolveTax, wallClockToUtc, type PackageSale } from '@lessonkaki/shared';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { NO_EXPIRY } from '@lessonkaki/shared';
import { CreditTx, readOwed } from './creditTx';
import { audit, notFound, now, readAll, schoolRef, type Actor } from './db';
import { assertCodeUsable, discountCentsFor, normaliseCode } from './discountCodes';

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------
// sellPackage: invoice + lot + grant, then settle the oldest owed lessons onto the new lot
// ---------------------------------------------------------------------------------------------

export interface SellPackageInput {
  schoolId: string;
  studentId: string;
  packageId: string;
  /** One per user action (the client makes it when the sell dialog opens). Retries return the first result. */
  idempotencyKey: string;
  /** Set by the HitPay webhook only: the student already paid, so sell even if the package was retired since. */
  paidOnline?: boolean;
  /** Expiry as a wall date in the school's zone (inclusive), null = never; omitted = the package's validity. */
  validUntil?: string | null;
  /** Off the package price: a percentage (0-100) or an amount in cents. */
  discount?: { kind: 'percent' | 'amount'; value: number } | null;
  /**
   * A discount code (discountCodes.ts) instead of `discount`: checked here and counted as used. The HitPay
   * webhook passes the `discount` the student was quoted along with the code, and the sale is counted without
   * re-checking, because the student already paid that price.
   */
  discountCode?: string | null;
  /** Staff note, kept on the invoice and the package. */
  note?: string | null;
}

/** "Voice lessons with Daniel · 12 lessons": the package's subject and its teachers' first names. */
export async function packageLabel(
  tx: FirebaseFirestore.Transaction,
  school: FirebaseFirestore.DocumentReference,
  pkg: FirebaseFirestore.DocumentData,
): Promise<string> {
  const n = pkg.sessions as number;
  const count = `${n} ${n === 1 ? 'lesson' : 'lessons'}`;
  if (typeof pkg.subjectId !== 'string') return `${pkg.name as string}`;
  const subject = await tx.get(school.collection('subjects').doc(pkg.subjectId));
  if (!subject.exists) return `${pkg.name as string}`;
  const ids = (subject.get('teacherIds') as string[] | undefined) ?? [];
  const teachers = ids.length ? await tx.getAll(...ids.map((id) => school.collection('teachers').doc(id))) : [];
  const names = teachers
    .filter((t) => t.exists && t.get('active') !== false)
    .map((t) => String(t.get('displayName') ?? '').trim().split(/\s+/)[0])
    .filter(Boolean);
  return `${subject.get('name') as string}${names.length ? ` with ${names.join(' / ')}` : ''} · ${count}`;
}

export interface SellPackageResult {
  invoiceId: string;
  invoiceNumber: string;
  enrolmentId: string;
  settled: number;
  sessionsRemaining: number;
}

export function formatInvoiceNumber(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(5, '0')}`;
}

export async function sellPackage(
  db: Firestore,
  input: SellPackageInput,
  actor: Actor,
  at: Date = new Date(),
): Promise<SellPackageResult> {
  const school = schoolRef(db, input.schoolId);
  const idemRef = school.collection('idempotency').doc(`sellPackage_${input.idempotencyKey}`);
  const studentRef = school.collection('students').doc(input.studentId);
  const packageRef = school.collection('packages').doc(input.packageId);
  const counterRef = school.collection('counters').doc('invoice');

  return db.runTransaction(async (tx) => {
    // ---- reads ----
    const [idem, schoolSnap, studentSnap, pkgSnap, counterSnap] = await readAll(
      tx,
      idemRef,
      school,
      studentRef,
      packageRef,
      counterRef,
    );
    if (idem.exists) {
      if (idem.get('studentId') !== input.studentId || idem.get('packageId') !== input.packageId) {
        throw new HttpsError('already-exists', 'This idempotency key was already used for a different sale');
      }
      return idem.get('result') as SellPackageResult;
    }
    if (!schoolSnap.exists) notFound('School');
    if (!studentSnap.exists) notFound('Student');
    if (!pkgSnap.exists) notFound('Package');
    if (studentSnap.get('status') === 'archived') {
      throw new HttpsError('failed-precondition', 'This student is archived');
    }
    const pkg = pkgSnap.data()!;
    if (pkg.active === false && !input.paidOnline) throw new HttpsError('failed-precondition', 'This package is no longer sold');
    const sessions = pkg.sessions as number;
    if (!Number.isInteger(sessions) || sessions < 1) {
      throw new HttpsError('failed-precondition', 'Package has no session count');
    }

    const label = await packageLabel(tx, school, pkg);
    const timeZone = (schoolSnap.get('timezone') as string | undefined) ?? 'Asia/Singapore';
    const codeRef = input.discountCode ? school.collection('discountCodes').doc(normaliseCode(input.discountCode)) : null;
    const codeSnap = codeRef ? await tx.get(codeRef) : null;
    let discount = input.discount;
    if (codeRef && !input.paidOnline) discount = assertCodeUsable(codeSnap!.data(), input.packageId, timeZone, at);
    const ct = new CreditTx(tx, school, actor, at);
    const owed = await readOwed(ct, input.schoolId, input.studentId);
    // An offer can extend the packages the student already has (see PackageSale.extendDays).
    const extendDays = (pkg.sale as PackageSale | null | undefined)?.extendDays ?? 0;
    const heldLots =
      extendDays > 0
        ? (await tx.get(school.collection('enrolments').where('studentId', '==', input.studentId).where('status', '==', 'active'))).docs
        : [];

    // ---- writes ----
    const nowTs = Timestamp.fromDate(at);
    const validityDays = pkg.validityDays as number | null | undefined;
    const validUntil =
      input.validUntil === undefined
        ? Timestamp.fromDate(validityDays ? new Date(at.getTime() + validityDays * DAY_MS) : NO_EXPIRY)
        : input.validUntil === null
          ? Timestamp.fromDate(NO_EXPIRY)
          : // Through the end of that day in the school's zone.
            Timestamp.fromDate(new Date(wallClockToUtc(input.validUntil, '00:00', timeZone).getTime() + DAY_MS - 1));
    if (validUntil.toMillis() < at.getTime()) throw new HttpsError('invalid-argument', 'The expiry date is in the past');
    const subtotalCents = pkg.priceCents as number;
    const discountCents = discount ? discountCentsFor(subtotalCents, discount) : 0;
    if (codeRef && codeSnap!.exists) tx.update(codeRef, { usedCount: FieldValue.increment(1), updatedAt: now() });
    // Tax as the school has it set today; the invoice keeps its own copy so later setting changes don't touch it.
    const tax = resolveTax(schoolSnap.get('tax'));
    const { taxCents, totalCents: priceCents } = applyTax(subtotalCents - discountCents, tax);
    const note = input.note?.trim().slice(0, 1000) || null;
    const currency = (schoolSnap.get('currency') as string | undefined) ?? 'SGD';

    const n = counterSnap.exists ? (counterSnap.get('next') as number) : 1;
    const invoiceNumber = formatInvoiceNumber((schoolSnap.get('invoicePrefix') as string | undefined) ?? 'INV', n);
    tx.set(counterRef, { next: n + 1, updatedAt: now() });

    const invoiceRef = school.collection('invoices').doc();
    const lotRef = school.collection('enrolments').doc();

    tx.create(invoiceRef, {
      number: invoiceNumber,
      studentId: input.studentId,
      currency,
      lines: [
        {
          desc: label,
          qty: 1,
          unitCents: subtotalCents,
          packageId: input.packageId,
          enrolmentId: lotRef.id,
        },
      ],
      subtotalCents,
      discountCents,
      discountCode: codeRef && discountCents > 0 ? codeRef.id : null,
      taxCents,
      tax: tax.enabled ? { rate: tax.rate, label: tax.label, inclusive: tax.inclusive, regNo: tax.regNo } : null,
      note,
      moneyCreditAppliedCents: 0,
      totalCents: priceCents,
      paidCents: 0,
      pendingCents: priceCents,
      // Nothing to collect (100% discount / free package): settled from the start, no payment to record.
      status: priceCents === 0 ? 'paid' : 'sent',
      ...(priceCents === 0 ? { paidAt: nowTs } : {}),
      overdueSince: null,
      issueDate: nowTs,
      dueDate: Timestamp.fromDate(new Date(at.getTime() + 7 * DAY_MS)),
      createdBy: actor.uid,
      createdAt: now(),
      updatedAt: now(),
    });

    const lot = ct.newLot(
      lotRef,
      {
        studentId: input.studentId,
        packageId: input.packageId,
        packageName: label,
        note,
        invoiceId: invoiceRef.id,
        validFrom: nowTs,
        validUntil,
      },
      sessions,
      { type: 'grant', invoiceId: invoiceRef.id, idempotencyKey: `sellPackage:${input.idempotencyKey}:grant` },
    );
    const extended: string[] = [];
    for (const l of heldLots) {
      const until = (l.get('validUntil') as Timestamp).toMillis();
      // Never the offer's own packages, never twice for the same offer, nothing already expired or without an expiry.
      if (l.get('packageId') === input.packageId || ((l.get('extendedBy') as string[] | undefined) ?? []).includes(input.packageId)) continue;
      if ((l.get('sessionsRemaining') as number) < 1 || until < at.getTime() || until >= NO_EXPIRY.getTime()) continue;
      tx.update(l.ref, {
        validUntil: Timestamp.fromMillis(until + extendDays * DAY_MS),
        extendedBy: FieldValue.arrayUnion(input.packageId),
        updatedAt: now(),
      });
      extended.push(l.id);
    }
    const settled = ct.settleOwed(lot, owed, `sellPackage:${input.idempotencyKey}`, invoiceRef.id);
    ct.bump(input.studentId, { outstandingCents: priceCents });
    ct.flush();
    const remaining = lot.remaining;

    const result: SellPackageResult = {
      invoiceId: invoiceRef.id,
      invoiceNumber,
      enrolmentId: lotRef.id,
      settled,
      sessionsRemaining: remaining,
    };
    tx.create(idemRef, {
      studentId: input.studentId,
      packageId: input.packageId,
      result,
      actorUid: actor.uid,
      createdAt: now(),
    });
    audit(tx, school, actor, 'sellPackage', `invoices/${invoiceRef.id}`, { invoiceNumber, settled, ...(extended.length ? { extended, extendDays } : {}) });
    return result;
  });
}
