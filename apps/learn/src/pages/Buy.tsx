// /buy/:packageId, linked from ads, emails and the school's pricing page. Signed-out visitors see the offer
// (PublicBuy), sign up when they choose to buy, and come back here; then one tap opens HitPay.
import { ArrowRight, Check } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { formatMoney, percentOff, saleEnded, type PackageSale } from '@lessonkaki/shared';
import { call, errorMessage } from '../firebase';
import { AuthShell } from '../components/AuthShell';
import { saleDay } from '../components/Offers';
import { useDoc, useProfile, useSchool, useSiteSchoolId } from '../hooks';
import { useStudentIds } from '../session';
import { track, useTrackPackageView } from '../track';

const startCheckout = call<{ schoolId: string; packageId: string; code?: string | null }, { checkoutId: string; url: string }>('startCheckout');
const previewDiscountCode = call<
  { schoolId: string; packageId: string; code: string },
  { code: string; discountCents: number; totalCents: number }
>('previewDiscountCode');

interface Pkg {
  name: string;
  sessions: number;
  priceCents: number;
  validityDays: number | null;
  sellsOnline?: boolean;
  active?: boolean;
  sale?: PackageSale | null;
}

/** Price, what's included, the small print. `action` sits right under the price, in view on a phone. */
function PackageDetails({ p, action }: { p: Pkg; action?: ReactNode }) {
  const perLesson = p.sessions > 1 ? Math.round(p.priceCents / p.sessions) : null;
  return (
    <>
      <p className="buy-price">
        {formatMoney(p.priceCents)}
        {percentOff(p.priceCents, p.sale) !== null && <s>{formatMoney(p.sale!.usualPriceCents!)}</s>}
      </p>
      {action}
      <ul className="buy-points">
        <li>
          <Check size={18} weight="bold" aria-hidden="true" />
          {p.sessions} {p.sessions === 1 ? 'lesson' : 'lessons'}, 45 minutes each{perLesson ? ` (${formatMoney(perLesson)} a lesson)` : ''}
        </li>
        {p.validityDays && (
          <li>
            <Check size={18} weight="bold" aria-hidden="true" />
            Use within {p.validityDays} days
          </li>
        )}
        {p.sale?.terms.map((line) => (
          <li key={line}>
            <Check size={18} weight="bold" aria-hidden="true" />
            {line}
          </li>
        ))}
        {p.sale?.until && (
          <li>
            <Check size={18} weight="bold" aria-hidden="true" />
            On sale until the end of {saleDay(p.sale.until)}
          </li>
        )}
        <li>
          <Check size={18} weight="bold" aria-hidden="true" />
          Pay online with HitPay: card, PayNow, GrabPay, ShopeePay and more
        </li>
      </ul>
    </>
  );
}

/**
 * The same package for someone signed out, e.g. from an ad: the offer first, the account after they
 * choose to buy. Only packages on offer are public; any other goes to sign-up as before.
 */
export function PublicBuy({ signUpUrl }: { signUpUrl: string }) {
  const { packageId = '' } = useParams();
  const site = useSiteSchoolId();
  const profile = useProfile(site.schoolId);
  const pkg = useDoc<Pkg>(site.schoolId && /^[A-Za-z0-9_-]+$/.test(packageId) ? `schools/${site.schoolId}/packages/${packageId}` : null);
  const p = pkg.data;
  useTrackPackageView(profile.data, p ? packageId : null);
  if (site.loading || pkg.loading) return <div className="boot" aria-busy="true" />;
  if (!p) return <Navigate to={signUpUrl} replace />;
  if (saleEnded(p.sale, 'Asia/Singapore')) {
    return (
      <AuthShell>
        <h1>This offer has ended</h1>
        <p className="lede">Sign in or create an account to see the other packages.</p>
        <Link className="btn btn-block" to="/sign-in">
          Continue
        </Link>
      </AuthShell>
    );
  }
  const off = percentOff(p.priceCents, p.sale);
  const buy = (
    <Link className="btn btn-block" to={signUpUrl}>
      Buy now
      <ArrowRight size={18} weight="bold" aria-hidden="true" />
    </Link>
  );
  return (
    <AuthShell>
      {off !== null && (
        <p className="buy-flag">
          {off}% off{p.sale?.until ? `, ends ${saleDay(p.sale.until)}` : ''}
        </p>
      )}
      <h1>{p.name}</h1>
      <PackageDetails p={p} action={buy} />
      {buy}
      <p className="meta">Next: your name and email, then payment. You pick your lesson times after that.</p>
      {profile.data?.whatsapp && (
        <p className="auth-switch">
          Questions first?{' '}
          <a href={profile.data.whatsapp} target="_blank" rel="noreferrer">
            WhatsApp the studio
          </a>
        </p>
      )}
    </AuthShell>
  );
}

export function Buy() {
  const { packageId = '' } = useParams();
  const { schoolId } = useStudentIds();
  const pkg = useDoc<Pkg>(/^[A-Za-z0-9_-]+$/.test(packageId) ? `schools/${schoolId}/packages/${packageId}` : null);
  const { timeZone, currency } = useSchool();
  const profile = useProfile(schoolId);
  useTrackPackageView(profile.data, pkg.data ? packageId : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeText, setCodeText] = useState('');
  const [applied, setApplied] = useState<{ code: string; discountCents: number; totalCents: number } | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);

  if (pkg.loading) return <div className="skeleton skeleton-hero" aria-busy="true" />;
  const p = pkg.data;
  const ended = saleEnded(p?.sale, timeZone);
  if (!p || p.active === false || !p.sellsOnline || ended) {
    return (
      <article className="empty">
        <h2>{ended ? 'This offer has ended' : "That package isn't sold online"}</h2>
        <p>See what you can book or buy on the booking page.</p>
        <Link className="btn" to="/book">
          Go to booking
        </Link>
      </article>
    );
  }

  async function applyCode() {
    setCodeError(null);
    setApplied(null);
    if (!codeText.trim()) return;
    setBusy(true);
    try {
      setApplied(await previewDiscountCode({ schoolId, packageId, code: codeText }));
    } catch (err) {
      setCodeError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function pay() {
    setBusy(true);
    setError(null);
    track(profile.data, 'InitiateCheckout', { packageId, valueCents: applied?.totalCents ?? p!.priceCents, currency });
    try {
      const { url } = await startCheckout({ schoolId, packageId, code: applied?.code ?? null });
      window.location.assign(url); // HitPay; it returns to /book?checkout=...
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="stack-lg">
      <header className="page-head">
        <h1>{p.name}</h1>
        <p className="lede">After paying you pick your lesson times straight away.</p>
      </header>
      <article className="buy-card">
        <PackageDetails p={p} />
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void applyCode();
          }}
        >
          <label className="field">
            <span>Discount code</span>
            <input
              value={codeText}
              onChange={(e) => {
                setCodeText(e.target.value);
                setApplied(null);
                setCodeError(null);
              }}
              maxLength={40}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button type="submit" className="btn btn-ghost" disabled={busy || !codeText.trim()}>
            Apply code
          </button>
          {codeError && <p className="form-error" role="alert">{codeError}</p>}
          {applied && (
            <p role="status">
              {applied.code} applied: {formatMoney(applied.discountCents)} off.
            </p>
          )}
        </form>
        <button className="btn btn-block" onClick={pay} disabled={busy}>
          {busy ? 'Opening payment' : `Pay ${formatMoney(applied ? applied.totalCents : p.priceCents)}`}
          {!busy && <ArrowRight size={18} weight="bold" aria-hidden="true" />}
        </button>
        {error && <p className="form-error" role="alert">{error}</p>}
      </article>
    </div>
  );
}
