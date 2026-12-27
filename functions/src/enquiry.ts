// The public enquiry form on the learn site (/enquire). A new person becomes a lead (status 'lead', no
// login), which shows on teach's Leads page and emails the owner through the students trigger. Someone
// already on file keeps their record: nothing they typed replaces it, it is added to their notes, and the
// owner is emailed. The answer is the same either way, so the form never reveals who is on file.
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { wallDateOf } from '@lessonkaki/shared';
import { enqueueAlert } from './alerts';
import { now } from './db';
import { normalisePhone } from './signup';

/** Enquiries per school per hour, before the form says to try later (abuse guard). */
export const MAX_ENQUIRIES_PER_HOUR = 30;
const HOUR_MS = 3_600_000;

export interface EnquiryInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  host: string;
  /** Ticked "I have read the terms & conditions". */
  terms: boolean;
  /** Ticked the optional emailer box. */
  marketing: boolean;
}

export async function submitEnquiry(db: Firestore, input: EnquiryInput, at: Date = new Date()): Promise<'created' | 'onFile'> {
  if (!input.terms) throw new HttpsError('invalid-argument', 'Please read and accept the terms & conditions');
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (!firstName || !lastName) throw new HttpsError('invalid-argument', 'Enter your first and last name');
  const phone = normalisePhone(input.phone);
  if (!phone) throw new HttpsError('invalid-argument', 'Enter a phone number like 9123 4567 or +44 7700 900123');
  const email = input.email.trim().toLowerCase();

  const site = await db.collection('publicSchools').doc(input.host).get();
  const schoolId = site.get('site') === 'learn' ? (site.get('schoolId') as string) : null;
  if (!schoolId) throw new HttpsError('failed-precondition', 'This site is not set up for enquiries');
  const school = db.collection('schools').doc(schoolId);
  const [schoolSnap, profile] = await Promise.all([school.get(), school.collection('public').doc('profile').get()]);
  const termsUrl = profile.get('termsUrl') as string | undefined;
  if (profile.get('enquiryForm') !== true || !termsUrl) throw new HttpsError('failed-precondition', 'This school does not take enquiries here');

  const atTs = Timestamp.fromDate(at);
  const today = wallDateOf(at, (schoolSnap.get('timezone') as string | undefined) ?? 'Asia/Singapore');
  const counter = school.collection('counters').doc('enquiries');

  // One transaction, so pressing the button twice can't make two leads.
  return db.runTransaction(async (tx) => {
    const c = await tx.get(counter);
    const matches = await tx.get(school.collection('students').where('email', '==', email));
    const start = (c.get('windowStart') as Timestamp | undefined)?.toMillis() ?? 0;
    const inWindow = at.getTime() - start < HOUR_MS;
    const count = inWindow ? ((c.get('count') as number | undefined) ?? 0) : 0;
    if (count >= MAX_ENQUIRIES_PER_HOUR) throw new HttpsError('resource-exhausted', 'Too many enquiries right now. Please try again in an hour.');
    tx.set(counter, { windowStart: Timestamp.fromMillis(inWindow ? start : at.getTime()), count: count + 1 });

    const onFile = matches.docs.find((d) => d.get('status') !== 'archived');
    if (onFile) {
      const notes = (onFile.get('notes') as string | undefined)?.trim();
      const line = `Enquiry form ${today}: ${firstName} ${lastName}, ${phone}.`;
      tx.update(onFile.ref, {
        notes: notes ? `${notes}\n${line}` : line,
        'consent.termsUrl': termsUrl,
        'consent.termsAcceptedAt': atTs,
        // An unticked box is not an opt-out: it leaves an earlier opt-in alone.
        ...(input.marketing ? { 'consent.marketing': true, 'consent.marketingAt': atTs } : {}),
        // A lost lead who writes in again is open again.
        ...(onFile.get('status') === 'lead' && onFile.get('lead.stage') === 'lost'
          ? { 'lead.stage': 'new', 'lead.lostReason': FieldValue.delete(), 'lead.closedAt': null }
          : {}),
        updatedAt: now(),
      });
      enqueueAlert(
        tx,
        school,
        `enquiry_${onFile.id}_${at.getTime()}`,
        { type: 'lead.added', studentId: onFile.id, source: 'enquiry', returning: true },
        { uid: 'enquiry', role: 'system' },
        at,
      );
      return 'onFile';
    }

    tx.create(school.collection('students').doc(), {
      firstName,
      lastName,
      preferredName: null,
      email,
      phone,
      status: 'lead',
      lead: { stage: 'new', followUpOn: null, lostReason: null, closedAt: null },
      studentCode: null,
      legacyId: null,
      referralSource: null,
      signupSource: 'enquiry',
      consent: {
        pdpaNoticeVersion: (schoolSnap.get('pdpa.noticeVersion') as string | undefined) ?? null,
        acceptedAt: atTs,
        termsUrl,
        termsAcceptedAt: atTs,
        marketing: input.marketing,
        marketingAt: input.marketing ? atTs : null,
      },
      createdOn: today,
      notes: '',
      summary: { sessionsAvailable: 0, sessionsOwed: 0, outstandingCents: 0, moneyCreditCents: 0 },
      createdAt: now(),
      updatedAt: now(),
    });
    return 'created';
  });
}
