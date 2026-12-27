// Public enquiry form: leave your details and the studio gets back to you. Sent enquiries appear on
// teach's Leads page. Per school: needs `enquiryForm` and `termsUrl` in the public profile.
import { ArrowRight } from '@phosphor-icons/react';
import { useState, type FormEvent } from 'react';
import { Navigate } from 'react-router';
import { AuthShell } from '../components/AuthShell';
import { call, errorMessage } from '../firebase';
import { useProfile, useSiteSchoolId } from '../hooks';
import { DIAL_CODES } from './SignIn';

const submitEnquiry = call<
  { firstName: string; lastName: string; email: string; phone: string; terms: true; marketing: boolean },
  { ok: true }
>('submitEnquiry');

export function Enquire() {
  const site = useSiteSchoolId();
  const profile = useProfile(site.schoolId);
  const [form, setForm] = useState({ firstName: '', lastName: '', email: '', dial: '+65', phone: '', terms: false, marketing: false });
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (site.loading || profile.loading) return <div className="boot" aria-busy="true" />;
  const p = profile.data;
  if (!p?.enquiryForm || !p.termsUrl) return <Navigate to="/" replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await submitEnquiry({
        firstName: form.firstName,
        lastName: form.lastName,
        email: form.email.trim().toLowerCase(),
        phone: `${form.dial} ${form.phone.replace(/^0+/, '')}`,
        terms: true,
        marketing: form.marketing,
      });
      setSent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <AuthShell footLabel="Questions?">
        <h1>Thanks, {form.firstName.trim()}</h1>
        <p className="lede" role="status">We have your details and will get back to you soon.</p>
        {p.whatsapp && (
          <p className="meta">
            Can't wait? <a href={p.whatsapp} target="_blank" rel="noreferrer">WhatsApp us</a>.
          </p>
        )}
      </AuthShell>
    );
  }

  return (
    <AuthShell footLabel="Questions?">
      <h1>Interested in lessons?</h1>
      <p className="lede">Leave your details and we'll get back to you.</p>
      <form onSubmit={submit} className="form">
        <div className="field-row">
          <label className="field">
            <span className="field-label">First name</span>
            <input required maxLength={80} autoComplete="given-name" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />
          </label>
          <label className="field">
            <span className="field-label">Last name</span>
            <input required maxLength={80} autoComplete="family-name" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
          </label>
        </div>
        <label className="field">
          <span className="field-label">Email</span>
          <input type="email" required maxLength={200} autoComplete="email" inputMode="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">Phone number</span>
          <div className="phone-row code-first">
            <select aria-label="Country code" value={form.dial} onChange={(e) => setForm({ ...form, dial: e.target.value })}>
              {DIAL_CODES.map(([code, name]) => (
                <option key={code} value={code}>
                  {code} {name}
                </option>
              ))}
            </select>
            <input type="tel" aria-label="Phone number" required maxLength={20} autoComplete="tel-national" inputMode="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </div>
        </label>
        <label className="check">
          <input type="checkbox" required checked={form.terms} onChange={(e) => setForm({ ...form, terms: e.target.checked })} />
          <span>
            I have read the <a href={p.termsUrl} target="_blank" rel="noreferrer">terms &amp; conditions</a>.
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={form.marketing} onChange={(e) => setForm({ ...form, marketing: e.target.checked })} />
          <span>Sign me up for {p.name}'s emailer, for exclusive promos &amp; events (optional).</span>
        </label>
        <button className="btn btn-block" disabled={busy}>
          {busy ? 'Sending' : 'Send'}
          {!busy && <ArrowRight size={18} weight="bold" aria-hidden="true" />}
        </button>
        {error && <p className="form-error" role="alert">{error}</p>}
        <p className="meta">
          We use your details to reply to you.
          {p.privacyUrl && (
            <>
              {' '}
              See our <a href={p.privacyUrl} target="_blank" rel="noreferrer">privacy notice</a>.
            </>
          )}
        </p>
      </form>
    </AuthShell>
  );
}
