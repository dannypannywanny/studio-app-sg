// Creates or updates one package (usually a special offer) from functions/scripts/schools/<name>.json.
//   pnpm --filter functions exec tsx scripts/setup-offer.ts --project class-app-sg --file scripts/schools/sywh-xmas-2026.json
// It is on sale as soon as this runs, so deploy functions, rules and the learn site first.
import { readFileSync } from 'node:fs';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { argValue, initTarget } from './target';

async function main() {
  const target = initTarget();
  const file = argValue(process.argv, 'file');
  if (!file) throw new Error('--file is required');
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as { schoolId: string; packageId: string; package: Record<string, unknown> };
  const school = getFirestore().collection('schools').doc(cfg.schoolId);
  const subject = await school.collection('subjects').doc(String(cfg.package.subjectId)).get();
  if (!subject.exists) throw new Error(`Subject ${String(cfg.package.subjectId)} not found in ${cfg.schoolId}`);
  const ref = school.collection('packages').doc(cfg.packageId);
  const ts = FieldValue.serverTimestamp();
  const had = (await ref.get()).exists;
  await ref.set({ ...cfg.package, updatedAt: ts, ...(had ? {} : { createdAt: ts }) }, { merge: true });
  console.log(`${had ? 'Updated' : 'Created'} package ${cfg.packageId} for ${cfg.schoolId} in ${target.projectId}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
