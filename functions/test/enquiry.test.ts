import { describe, expect, it } from 'vitest';
import { MAX_ENQUIRIES_PER_HOUR, submitEnquiry, type EnquiryInput } from '../src/enquiry';
import { db, makeSchool } from './helpers';

const TERMS = 'https://school.example.test/terms/';

async function setup(profile: Record<string, unknown> = { enquiryForm: true, termsUrl: TERMS }) {
  const t = await makeSchool();
  const host = `learn-${t.schoolId.replace(/_/g, '-')}.example.test`;
  await db.doc(`publicSchools/${host}`).set({ schoolId: t.schoolId, site: 'learn' });
  await db.doc(`schools/${t.schoolId}/public/profile`).set({ name: 'School', ...profile });
  const students = db.collection(`schools/${t.schoolId}/students`);
  const form = (extra: Partial<EnquiryInput> = {}): EnquiryInput => ({
    firstName: 'Nova', lastName: 'Tan', email: 'nova@example.test', phone: '9123 4567', host, terms: true, marketing: false, ...extra,
  });
  const find = async () => (await students.where('email', '==', 'nova@example.test').get()).docs;
  const alerts = async () => (await db.collection(`schools/${t.schoolId}/alerts`).get()).docs;
  return { students, form, find, alerts };
}

describe('submitEnquiry', () => {
  it('adds a lead with the terms and emailer choice recorded', async () => {
    const { form, find } = await setup();
    expect(await submitEnquiry(db, form({ email: 'NOVA@example.test', marketing: true }))).toBe('created');
    const [lead] = await find();
    expect(lead!.data()).toMatchObject({
      firstName: 'Nova', lastName: 'Tan', phone: '+6591234567', status: 'lead', signupSource: 'enquiry',
      lead: { stage: 'new' }, consent: { termsUrl: TERMS, marketing: true },
    });
    expect(lead!.get('consent.termsAcceptedAt')).toBeTruthy();
    expect(lead!.get('consent.marketingAt')).toBeTruthy();
  });

  it('leaves the emailer off unless ticked', async () => {
    const { form, find } = await setup();
    await submitEnquiry(db, form());
    expect((await find())[0]!.get('consent')).toMatchObject({ marketing: false, marketingAt: null });
  });

  it('refuses without the terms, a last name or a usable phone', async () => {
    const { form, find } = await setup();
    for (const bad of [{ terms: false }, { lastName: ' ' }, { phone: '123' }]) await expect(submitEnquiry(db, form(bad))).rejects.toThrow();
    expect(await find()).toHaveLength(0);
  });

  it('is off until the school turns it on and has a terms link', async () => {
    for (const profile of [{}, { enquiryForm: true }, { termsUrl: TERMS }]) {
      const { form } = await setup(profile);
      await expect(submitEnquiry(db, form())).rejects.toThrow('does not take enquiries');
    }
  });

  it('keeps the record of someone already on file, never undoes an opt-in, and tells the owner', async () => {
    const { students, form, find, alerts } = await setup();
    await students.doc('past').set({ firstName: 'Nova', lastName: 'T', email: 'nova@example.test', phone: '+6580000000', status: 'inactive', notes: 'Alto', consent: { marketing: true } });
    expect(await submitEnquiry(db, form())).toBe('onFile');
    const docs = await find();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.data()).toMatchObject({ lastName: 'T', phone: '+6580000000', status: 'inactive', consent: { marketing: true, termsUrl: TERMS } });
    expect(docs[0]!.get('notes')).toMatch(/^Alto\nEnquiry form .*\+6591234567\.$/);
    expect((await alerts()).map((a) => a.get('data'))).toEqual([{ studentId: 'past', source: 'enquiry', returning: true }]);
  });

  it('reopens a lost lead', async () => {
    const { students, form, find } = await setup();
    await students.doc('l').set({ firstName: 'Nova', lastName: 'Tan', email: 'nova@example.test', status: 'lead', lead: { stage: 'lost', lostReason: 'Price' } });
    await submitEnquiry(db, form());
    expect((await find())[0]!.get('lead')).toEqual({ stage: 'new', closedAt: null });
  });

  it('makes one lead when the form is sent twice at once', async () => {
    const { form, find } = await setup();
    await Promise.all([submitEnquiry(db, form()), submitEnquiry(db, form())]);
    expect(await find()).toHaveLength(1);
  });

  it('caps enquiries per hour', async () => {
    const { form } = await setup();
    const at = new Date();
    for (let i = 0; i < MAX_ENQUIRIES_PER_HOUR; i++) await submitEnquiry(db, form({ email: `n${i}@example.test` }), at);
    await expect(submitEnquiry(db, form({ email: 'last@example.test' }), at)).rejects.toThrow('Too many enquiries');
    await expect(submitEnquiry(db, form({ email: 'last@example.test' }), new Date(at.getTime() + 3_600_001))).resolves.toBe('created');
  });
});
