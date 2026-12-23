// Security rules, against the Firestore and Storage emulators. The Admin SDK used by the engine bypasses
// rules; these tests act as signed-in clients with the custom claims setMemberRole issues.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { ref, getBytes, uploadString } from 'firebase/storage';
import { afterAll, beforeAll, describe, it } from 'vitest';

const hostPort = (env: string | undefined, fallback: string) => {
  const [host, port] = (env ?? fallback).split(':');
  return { host: host!, port: Number(port) };
};

let env: RulesTestEnvironment;
const A = `rA_${randomUUID().slice(0, 6)}`;
const B = `rB_${randomUUID().slice(0, 6)}`;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-lessonkaki',
    firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'), ...hostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8180') },
    storage: { rules: readFileSync(new URL('../../storage.rules', import.meta.url), 'utf8'), ...hostPort(process.env.FIREBASE_STORAGE_EMULATOR_HOST, '127.0.0.1:9198') },
  });
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const s of [A, B]) {
      await setDoc(doc(db, `schools/${s}`), { name: s, policy: {}, gateways: { hitpay: { enabled: false } } });
      await setDoc(doc(db, `schools/${s}/students/stu1`), { firstName: 'Ada', status: 'active', summary: { sessionsAvailable: 1 } });
      await setDoc(doc(db, `schools/${s}/students/stu2`), { firstName: 'Ben', status: 'active', summary: { sessionsAvailable: 0 } });
      await setDoc(doc(db, `schools/${s}/invoices/inv1`), { studentId: 'stu1', status: 'sent', totalCents: 100 });
      await setDoc(doc(db, `schools/${s}/invoices/inv2`), { studentId: 'stu2', status: 'sent', totalCents: 100 });
      await setDoc(doc(db, `schools/${s}/ledger/e1`), { studentId: 'stu1', delta: 4 });
      await setDoc(doc(db, `schools/${s}/packages/p1`), { name: '4 Sessions', active: true });
      await setDoc(doc(db, `schools/${s}/packages/offer`), { name: 'Offer', active: true, sellsOnline: true, featured: true });
      await setDoc(doc(db, `schools/${s}/packages/offOffer`), { name: 'Old offer', active: false, sellsOnline: true, featured: true });
      await setDoc(doc(db, `schools/${s}/lessons/l1`), { teacherId: 't1', studentIds: ['stu1'], status: 'scheduled' });
      await setDoc(doc(db, `schools/${s}/lessons/l2`), { teacherId: 't2', studentIds: ['stu2'], status: 'scheduled' });
      await setDoc(doc(db, `schools/${s}/lessons/l1/attendees/stu1`), { schoolId: s, studentId: 'stu1', status: 'booked' });
      await setDoc(doc(db, `schools/${s}/lessons/l2/attendees/stu2`), { schoolId: s, studentId: 'stu2', status: 'booked' });
      await setDoc(doc(db, `schools/${s}/members/owner-${s}`), { role: 'owner' });
      await setDoc(doc(db, `schools/${s}/public/profile`), { name: s });
      await setDoc(doc(db, `schools/${s}/alerts/a1`), { type: 'payment.recorded', status: 'sent' });
    }
  });
});

afterAll(async () => {
  await env?.cleanup();
});

const as = (uid: string, claims: Record<string, unknown>) => env.authenticatedContext(uid, claims).firestore();
// Staff sign in with a second factor (TOTP); tokens carry it as firebase.sign_in_second_factor.
const TOTP = { firebase: { sign_in_provider: 'password', sign_in_second_factor: 'totp' } };
const owner = () => as(`owner-${A}`, { r: { [A]: 'owner' }, ...TOTP });
const admin = () => as('admin-a', { r: { [A]: 'admin' }, ...TOTP });
const teacher = () => as('teacher-a', { r: { [A]: 'teacher' }, t: { [A]: 't1' }, ...TOTP });
const student = () => as('student-a', { r: { [A]: 'student' }, s: { [A]: 'stu1' } });
const anon = () => env.unauthenticatedContext().firestore();

describe('cross-school isolation', () => {
  it('staff of one school cannot read or write another school', async () => {
    await assertSucceeds(getDoc(doc(owner(), `schools/${A}/students/stu1`)));
    await assertFails(getDoc(doc(owner(), `schools/${B}`)));
    await assertFails(getDoc(doc(owner(), `schools/${B}/students/stu1`)));
    await assertFails(getDocs(collection(owner(), `schools/${B}/invoices`)));
    await assertFails(getDocs(collection(owner(), `schools/${B}/ledger`)));
    await assertFails(setDoc(doc(owner(), `schools/${B}/packages/x`), { name: 'x' }));
  });

  it('collection-group attendee reads are limited to staff of that school', async () => {
    await assertSucceeds(getDocs(query(collectionGroup(owner(), 'attendees'), where('schoolId', '==', A))));
    await assertFails(getDocs(query(collectionGroup(owner(), 'attendees'), where('schoolId', '==', B))));
    await assertFails(getDocs(query(collectionGroup(teacher(), 'attendees'), where('schoolId', '==', A))));
    await assertFails(getDocs(collectionGroup(owner(), 'attendees')));
  });

  it('signed-out visitors only see public pages', async () => {
    await assertSucceeds(getDoc(doc(anon(), `schools/${A}/public/profile`)));
    await assertFails(getDoc(doc(anon(), `schools/${A}`)));
    await assertFails(getDoc(doc(anon(), `schools/${A}/packages/p1`)));
    await assertFails(getDoc(doc(anon(), `schools/${A}/students/stu1`)));
  });
});

describe('no client writes to money and credit data', () => {
  const locked = ['ledger', 'moneyLedger', 'enrolments', 'invoices', 'payments', 'creditNotes', 'counters', 'auditLog', 'members', 'idempotency', 'jobs', 'series', 'lessons'];
  for (const name of locked) {
    it(`owner cannot write ${name}`, async () => {
      await assertFails(setDoc(doc(owner(), `schools/${A}/${name}/hack`), { studentId: 'stu1', delta: 99 }));
      await assertFails(addDoc(collection(owner(), `schools/${A}/${name}`), { studentId: 'stu1', delta: 99 }));
    });
  }

  it('nobody updates or deletes existing ledger entries, invoices or attendees', async () => {
    await assertFails(updateDoc(doc(owner(), `schools/${A}/ledger/e1`), { delta: 400 }));
    await assertFails(deleteDoc(doc(owner(), `schools/${A}/ledger/e1`)));
    await assertFails(updateDoc(doc(owner(), `schools/${A}/invoices/inv1`), { status: 'paid' }));
    await assertFails(updateDoc(doc(owner(), `schools/${A}/lessons/l1/attendees/stu1`), { status: 'present' }));
  });

  it('students cannot be created or edited with a balance, or linked to a login by a client', async () => {
    await assertSucceeds(setDoc(doc(admin(), `schools/${A}/students/new1`), { firstName: 'New', status: 'active' }));
    await assertFails(setDoc(doc(admin(), `schools/${A}/students/new2`), { firstName: 'New', summary: { sessionsAvailable: 50 } }));
    await assertSucceeds(updateDoc(doc(admin(), `schools/${A}/students/stu1`), { phone: '+6590000009' }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/students/stu1`), { 'summary.sessionsAvailable': 50 }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/students/stu1`), { uid: 'someone' }));
    await assertFails(deleteDoc(doc(owner(), `schools/${A}/students/stu2`)));
  });

  it('only the owner edits school settings, and never the payment gateways', async () => {
    await assertSucceeds(updateDoc(doc(owner(), `schools/${A}`), { name: 'Renamed' }));
    await assertFails(updateDoc(doc(owner(), `schools/${A}`), { 'gateways.hitpay.enabled': true }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}`), { name: 'Admin rename' }));
    await assertSucceeds(updateDoc(doc(owner(), `schools/${A}`), { alerts: { to: ['me@example.com'], events: { payments: false } } }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}`), { 'alerts.to': ['admin@example.com'] }));
    await assertFails(updateDoc(doc(owner(), `schools/${A}`), { 'mail.from': 'Someone <x@other-school.example>' }));
    await assertSucceeds(setDoc(doc(admin(), `schools/${A}/packages/p2`), { name: 'Trial', active: true }));
  });
});

describe('email alerts outbox', () => {
  it('staff read it; nobody writes it from a client; other roles and schools see nothing', async () => {
    await assertSucceeds(getDoc(doc(owner(), `schools/${A}/alerts/a1`)));
    await assertSucceeds(getDoc(doc(admin(), `schools/${A}/alerts/a1`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/alerts/a1`)));
    await assertFails(getDoc(doc(student(), `schools/${A}/alerts/a1`)));
    await assertFails(getDoc(doc(owner(), `schools/${B}/alerts/a1`)));
    await assertFails(setDoc(doc(owner(), `schools/${A}/alerts/a2`), { type: 'payment.recorded', status: 'pending' }));
    await assertFails(updateDoc(doc(owner(), `schools/${A}/alerts/a1`), { status: 'pending' }));
  });
});

describe('special offers', () => {
  it('featured packages on sale are public; everything else about packages is not', async () => {
    const anon = env.unauthenticatedContext().firestore();
    const pkgs = collection(anon, `schools/${A}/packages`);
    await assertSucceeds(getDocs(query(pkgs, where('featured', '==', true), where('sellsOnline', '==', true), where('active', '==', true))));
    await assertSucceeds(getDoc(doc(anon, `schools/${A}/packages/offer`)));
    await assertFails(getDoc(doc(anon, `schools/${A}/packages/offOffer`)));
    await assertFails(getDoc(doc(anon, `schools/${A}/packages/p1`)));
    await assertFails(getDocs(pkgs));
    await assertFails(setDoc(doc(anon, `schools/${A}/packages/x`), { featured: true }));
  });
});

describe('discount codes', () => {
  it('staff read them; nobody writes them from a client; teachers, students and other schools see nothing', async () => {
    await assertSucceeds(getDoc(doc(owner(), `schools/${A}/discountCodes/PROMO`)));
    await assertSucceeds(getDoc(doc(admin(), `schools/${A}/discountCodes/PROMO`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/discountCodes/PROMO`)));
    await assertFails(getDocs(collection(student(), `schools/${A}/discountCodes`)));
    await assertFails(getDoc(doc(owner(), `schools/${B}/discountCodes/PROMO`)));
    await assertFails(setDoc(doc(owner(), `schools/${A}/discountCodes/PROMO`), { kind: 'percent', value: 100, usedCount: 0 }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/discountCodes/PROMO`), { usedCount: 0 }));
  });
});

describe('teacher scoping', () => {
  it('sees own lessons and their attendees, not other teachers lessons, students or money', async () => {
    await assertSucceeds(getDoc(doc(teacher(), `schools/${A}/lessons/l1`)));
    await assertSucceeds(getDocs(query(collection(teacher(), `schools/${A}/lessons`), where('teacherId', '==', 't1'))));
    await assertSucceeds(getDoc(doc(teacher(), `schools/${A}/lessons/l1/attendees/stu1`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/lessons/l2`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/lessons/l2/attendees/stu2`)));
    await assertFails(getDocs(collection(teacher(), `schools/${A}/lessons`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/students/stu1`)));
    await assertFails(getDoc(doc(teacher(), `schools/${A}/invoices/inv1`)));
    await assertFails(setDoc(doc(teacher(), `schools/${A}/packages/p9`), { name: 'x' }));
    await assertSucceeds(getDoc(doc(teacher(), `schools/${A}/packages/p1`)));
  });
});

describe('student scoping', () => {
  it('reads only their own record, invoices, ledger and lessons', async () => {
    await assertSucceeds(getDoc(doc(student(), `schools/${A}/students/stu1`)));
    await assertFails(getDoc(doc(student(), `schools/${A}/students/stu2`)));
    await assertSucceeds(getDoc(doc(student(), `schools/${A}/invoices/inv1`)));
    await assertFails(getDoc(doc(student(), `schools/${A}/invoices/inv2`)));
    await assertSucceeds(getDocs(query(collection(student(), `schools/${A}/invoices`), where('studentId', '==', 'stu1'))));
    await assertFails(getDocs(collection(student(), `schools/${A}/invoices`)));
    await assertSucceeds(getDocs(query(collection(student(), `schools/${A}/ledger`), where('studentId', '==', 'stu1'))));
    await assertSucceeds(getDocs(query(collection(student(), `schools/${A}/lessons`), where('studentIds', 'array-contains', 'stu1'))));
    await assertFails(getDoc(doc(student(), `schools/${A}/lessons/l2`)));
    await assertFails(updateDoc(doc(student(), `schools/${A}/students/stu1`), { firstName: 'Changed' }));
    await assertFails(getDocs(collection(student(), `schools/${A}/members`)));
  });

  it("queries their own attendance across lessons (learn portal), nobody else's", async () => {
    const mine = (s: string, studentId: string) =>
      query(collectionGroup(student(), 'attendees'), where('schoolId', '==', s), where('studentId', '==', studentId));
    await assertSucceeds(getDocs(mine(A, 'stu1')));
    await assertFails(getDocs(mine(A, 'stu2')));
    await assertFails(getDocs(mine(B, 'stu1')));
    await assertFails(getDocs(query(collectionGroup(student(), 'attendees'), where('schoolId', '==', A))));
    await assertFails(getDocs(query(collectionGroup(anon(), 'attendees'), where('schoolId', '==', A), where('studentId', '==', 'stu1'))));
  });

  it('reads booking hours but cannot change them or see booking locks', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `schools/${A}/availability/t1`), { weekly: [] });
      await setDoc(doc(ctx.firestore(), `schools/${A}/slotLocks/t1_20270104`), { teacherId: 't1' });
    });
    await assertSucceeds(getDoc(doc(student(), `schools/${A}/availability/t1`)));
    await assertFails(setDoc(doc(student(), `schools/${A}/availability/t1`), { weekly: [] }));
    await assertFails(getDoc(doc(student(), `schools/${A}/slotLocks/t1_20270104`)));
    await assertFails(getDoc(doc(anon(), `schools/${A}/availability/t1`)));
  });

  it('reads only their own checkouts, and cannot write them', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `schools/${A}/checkouts/c1`), { studentId: 'stu1', status: 'pending' });
      await setDoc(doc(ctx.firestore(), `schools/${A}/checkouts/c2`), { studentId: 'stu2', status: 'pending' });
    });
    await assertSucceeds(getDoc(doc(student(), `schools/${A}/checkouts/c1`)));
    await assertFails(getDoc(doc(student(), `schools/${A}/checkouts/c2`)));
    await assertFails(updateDoc(doc(student(), `schools/${A}/checkouts/c1`), { status: 'paid' }));
  });

  it('members can read their own membership only', async () => {
    await assertSucceeds(getDoc(doc(owner(), `schools/${A}/members/owner-${A}`)));
    await assertFails(getDoc(doc(student(), `schools/${A}/members/owner-${A}`)));
  });
});

describe('events', () => {
  it('anyone reads published events; staff edit them but never the sold count; staff tick ticket holders in', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `schools/${A}/events/live`), { title: 'Live', published: true, soldQty: 2 });
      await setDoc(doc(ctx.firestore(), `schools/${A}/events/draft`), { title: 'Draft', published: false });
      await setDoc(doc(ctx.firestore(), `schools/${A}/checkouts/t1`), { kind: 'event', eventId: 'live', status: 'paid' });
    });
    await assertSucceeds(getDoc(doc(anon(), `schools/${A}/events/live`)));
    await assertSucceeds(getDocs(query(collection(anon(), `schools/${A}/events`), where('published', '==', true))));
    await assertFails(getDoc(doc(anon(), `schools/${A}/events/draft`)));
    await assertFails(getDocs(collection(anon(), `schools/${A}/events`)));
    await assertSucceeds(getDoc(doc(admin(), `schools/${A}/events/draft`)));
    await assertFails(updateDoc(doc(student(), `schools/${A}/events/live`), { title: 'x' }));
    await assertSucceeds(updateDoc(doc(admin(), `schools/${A}/events/live`), { venue: 'Studio' }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/events/live`), { soldQty: 0 }));
    await assertFails(setDoc(doc(admin(), `schools/${A}/events/new`), { title: 'New', soldQty: 5 }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/events/live`), { 'soldBySession.s1': 0 }));
    await assertSucceeds(setDoc(doc(admin(), `schools/${A}/events/new`), { title: 'New', published: false }));
    await assertFails(deleteDoc(doc(admin(), `schools/${A}/events/live`)));
    await assertSucceeds(updateDoc(doc(admin(), `schools/${A}/checkouts/t1`), { checkedInAt: new Date() }));
    await assertFails(updateDoc(doc(admin(), `schools/${A}/checkouts/t1`), { status: 'refunded' }));
    await assertFails(getDoc(doc(anon(), `schools/${A}/checkouts/t1`)));
  });
});

describe('storage', () => {
  it('invoice PDFs are never readable or writable by clients (signed URLs only)', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await uploadString(ref(ctx.storage(), `schools/${A}/invoices/inv1.pdf`), '%PDF-1.7 test');
    });
    await assertFails(getBytes(ref(env.authenticatedContext(`owner-${A}`, { r: { [A]: 'owner' } }).storage(), `schools/${A}/invoices/inv1.pdf`)));
    await assertFails(getBytes(ref(env.authenticatedContext('student-a', { r: { [A]: 'student' }, s: { [A]: 'stu1' } }).storage(), `schools/${A}/invoices/inv1.pdf`)));
    await assertFails(uploadString(ref(env.authenticatedContext(`owner-${A}`, { r: { [A]: 'owner' } }).storage(), `schools/${A}/x.pdf`), 'x'));
  });

  it('event pictures: owners and admins upload small images; nobody else, nothing else', async () => {
    const path = `schools/${A}/events/ev1/session-1.webp`;
    const store = (uid: string, claims: Record<string, unknown>) => env.authenticatedContext(uid, claims).storage();
    const img = { contentType: 'image/webp' };
    await assertSucceeds(uploadString(ref(store(`owner-${A}`, { r: { [A]: 'owner' }, ...TOTP }), path), 'img', 'raw', img));
    await assertSucceeds(getBytes(ref(store('admin-a', { r: { [A]: 'admin' }, ...TOTP }), path)));
    await assertSucceeds(uploadString(ref(store('admin-a', { r: { [A]: 'admin' }, ...TOTP }), path), 'img', 'raw', img));
    // No second factor, other roles, other schools, the public: refused.
    await assertFails(uploadString(ref(store(`owner-${A}`, { r: { [A]: 'owner' } }), path), 'img', 'raw', img));
    await assertFails(uploadString(ref(store('teacher-a', { r: { [A]: 'teacher' }, t: { [A]: 't1' }, ...TOTP }), path), 'img', 'raw', img));
    await assertFails(uploadString(ref(store('student-a', { r: { [A]: 'student' }, s: { [A]: 'stu1' } }), path), 'img', 'raw', img));
    await assertFails(uploadString(ref(store('owner-b', { r: { B: 'owner' }, ...TOTP }), path), 'img', 'raw', img));
    await assertFails(getBytes(ref(env.unauthenticatedContext().storage(), path)));
    // Not an image, or too big.
    await assertFails(uploadString(ref(store(`owner-${A}`, { r: { [A]: 'owner' }, ...TOTP }), `schools/${A}/events/ev1/x.pdf`), 'x', 'raw', { contentType: 'application/pdf' }));
    await assertFails(uploadString(ref(store(`owner-${A}`, { r: { [A]: 'owner' }, ...TOTP }), path), 'x'.repeat(5 * 1024 * 1024 + 1), 'raw', img));
  });
});

describe('staff second factor', () => {
  it('staff without a second factor get nothing, even their own school', async () => {
    const noMfa = as(`owner-${A}`, { r: { [A]: 'owner' } });
    await assertFails(getDoc(doc(noMfa, `schools/${A}`)));
    await assertFails(getDoc(doc(noMfa, `schools/${A}/students/stu1`)));
    await assertFails(setDoc(doc(noMfa, `schools/${A}/subjects/x`), { name: 'x' }));
    const teacherNoMfa = as('teacher-a', { r: { [A]: 'teacher' }, t: { [A]: 't1' } });
    await assertFails(getDoc(doc(teacherNoMfa, `schools/${A}/teachers/t1`)));
  });

  it('the emulator-only devNoMfa claim stands in for the second factor', async () => {
    const dev = as(`owner-${A}`, { r: { [A]: 'owner' }, devNoMfa: true });
    await assertSucceeds(getDoc(doc(dev, `schools/${A}/students/stu1`)));
  });

  it('students do not need a second factor', async () => {
    await assertSucceeds(getDoc(doc(student(), `schools/${A}/students/stu1`)));
  });
});
