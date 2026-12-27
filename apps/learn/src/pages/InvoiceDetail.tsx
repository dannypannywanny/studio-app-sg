import { ArrowLeft, ArrowRight, CheckCircle, DownloadSimple } from '@phosphor-icons/react';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { formatMoney } from '@lessonkaki/shared';
import { call, errorMessage } from '../firebase';
import { dayLabel } from '../format';
import { useDoc, useProfile, useSchool, type WithId } from '../hooks';
import { useStudentIds } from '../session';
import type { Invoice } from '../types';
import { invoiceStatus } from './Payments';

const getInvoicePdfUrl = call<{ schoolId: string; invoiceId: string }, { url: string; expiresAt: string }>('getInvoicePdfUrl');

const startInvoiceCheckout = call<{ schoolId: string; invoiceId: string }, { checkoutId: string; url: string }>('startInvoiceCheckout');

/** Opens HitPay for what's still owed; it returns here with ?checkout=... */
function PayOnline({ schoolId, invoice }: { schoolId: string; invoice: WithId<Invoice> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function pay() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await startInvoiceCheckout({ schoolId, invoiceId: invoice.id });
      window.location.assign(url);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <section aria-label="Pay online">
      <button className="btn btn-block" onClick={pay} disabled={busy}>
        {busy ? 'Opening payment' : `Pay ${formatMoney(invoice.pendingCents, invoice.currency)} online`}
        {!busy && <ArrowRight size={18} weight="bold" aria-hidden="true" />}
      </button>
      <p className="meta pay-note">Card and other methods, through HitPay. Your invoice updates by itself.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}

/** Back from HitPay: wait for the webhook to record the payment. */
function PaymentReturn({ schoolId, checkoutId, onClear }: { schoolId: string; checkoutId: string; onClear: () => void }) {
  const [params] = useSearchParams();
  const checkout = useDoc<{ status: string; amountCents: number; currency: string }>(`schools/${schoolId}/checkouts/${checkoutId}`);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 45_000);
    return () => clearTimeout(t);
  }, []);
  const c = checkout.data;
  const returned = params.get('status');
  if (c?.status === 'paid') {
    return (
      <article className="paid-note" role="status">
        <CheckCircle size={36} weight="fill" aria-hidden="true" className="done-mark" />
        <h2>Payment received</h2>
        <p>Thank you. We've recorded {formatMoney(c.amountCents, c.currency)} on this invoice.</p>
      </article>
    );
  }
  if (c?.status === 'unmatched' || c?.status === 'mismatch') {
    return (
      <div className="notice notice-warn" role="alert">
        <p>We received your payment but couldn't add it to this invoice. The studio will sort it out with you, so please don't pay again.</p>
      </div>
    );
  }
  if (c?.status === 'failed' || (returned && returned !== 'completed')) {
    return (
      <div className="notice notice-warn" role="alert">
        <p>The payment wasn't completed.</p>
        <button className="btn btn-sm btn-quiet" onClick={onClear}>
          Back to payment options
        </button>
      </div>
    );
  }
  return (
    <article className="paid-note" aria-busy="true">
      <h2>Confirming your payment</h2>
      <p>
        {slow
          ? 'This is taking longer than usual. Your invoice updates as soon as HitPay confirms; you can leave this page and come back.'
          : 'This usually takes a few seconds.'}
      </p>
      <div className="skeleton-line" />
    </article>
  );
}

/** PayNow QR for what's outstanding, from the payload the PDF function saved on the invoice. */
function PayNow({ invoice }: { invoice: WithId<Invoice> }) {
  const [svg, setSvg] = useState<string | null>(null);
  const payload = invoice.paynow?.payload;
  useEffect(() => {
    if (!payload) return;
    let live = true;
    QRCode.toString(payload, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#161616', light: '#ffffff' } }).then(
      (s) => live && setSvg(s),
    );
    return () => {
      live = false;
    };
  }, [payload]);
  if (!invoice.paynow || !svg) return null;
  return (
    <section className="paynow" aria-label="Pay with PayNow">
      <div className="paynow-qr" role="img" aria-label="PayNow QR code" dangerouslySetInnerHTML={{ __html: svg }} />
      <div className="paynow-text">
        <h2>Pay with PayNow</h2>
        <p>Scan with your banking app. The amount and reference are filled in for you.</p>
        <dl className="kv">
          <div>
            <dt>Amount</dt>
            <dd>{formatMoney(invoice.paynow.amountCents, invoice.currency)}</dd>
          </div>
          <div>
            <dt>Reference</dt>
            <dd>{invoice.paynow.reference}</dd>
          </div>
        </dl>
        <p className="meta">Payments show here once the studio records them, usually within a day.</p>
      </div>
    </section>
  );
}

export function InvoiceDetail() {
  const { invoiceId = '' } = useParams();
  const { schoolId } = useStudentIds();
  const school = useSchool();
  const profile = useProfile(schoolId);
  const [params, setParams] = useSearchParams();
  const checkoutId = /^[A-Za-z0-9]+$/.exec(params.get('checkout') ?? '')?.[0] ?? null;
  const invoice = useDoc<Invoice>(`schools/${schoolId}/invoices/${invoiceId}`);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  async function openPdf() {
    // Open the tab first (inside the tap) so phones don't block it as a pop-up.
    const tab = window.open('', '_blank');
    setPdfBusy(true);
    setPdfError(null);
    try {
      const { url } = await getInvoicePdfUrl({ schoolId, invoiceId });
      if (tab) tab.location.href = url;
      else window.location.assign(url);
    } catch (err) {
      tab?.close();
      setPdfError(errorMessage(err));
    } finally {
      setPdfBusy(false);
    }
  }

  const back = (
    <Link to="/payments" className="back">
      <ArrowLeft size={18} weight="bold" aria-hidden="true" />
      Payments
    </Link>
  );

  if (invoice.loading) return <div className="skeleton skeleton-hero" aria-busy="true" />;
  if (!invoice.data) {
    return (
      <div className="stack-lg">
        {back}
        <article className="empty">
          <h2>Invoice not found</h2>
          <p>It may have been replaced. Your current invoices are on the Payments page.</p>
        </article>
      </div>
    );
  }

  const inv = invoice.data;
  const status = invoiceStatus(inv);
  const tz = school.timeZone;
  const owing = (inv.status === 'sent' || inv.status === 'partial') && inv.pendingCents > 0;

  return (
    <div className="stack-lg">
      {back}
      <header className="page-head">
        <p className="inv-head">
          <span className={`tag tag-${status.tone}`}>{status.text}</span>
          <span className="meta">
            Issued {dayLabel(inv.issueDate.toDate(), tz)}
            {owing && <>, due {dayLabel(inv.dueDate.toDate(), tz)}</>}
          </span>
        </p>
        <h1>Invoice {inv.number}</h1>
      </header>

      {checkoutId ? (
        <PaymentReturn schoolId={schoolId} checkoutId={checkoutId} onClear={() => setParams({}, { replace: true })} />
      ) : (
        owing && (
          <>
            {profile.data?.payInvoicesOnline && <PayOnline schoolId={schoolId} invoice={inv} />}
            <PayNow invoice={inv} />
          </>
        )
      )}

      <section className="section">
        <ul className="lines">
          {inv.lines.map((l, i) => (
            <li key={i}>
              <span>
                {l.desc}
                {l.qty > 1 && <span className="meta"> × {l.qty}</span>}
              </span>
              <span className="num">{formatMoney(l.qty * l.unitCents, inv.currency)}</span>
            </li>
          ))}
        </ul>
        <dl className="totals">
          {inv.discountCents > 0 && (
            <div>
              <dt>Discount</dt>
              <dd className="num">-{formatMoney(inv.discountCents, inv.currency)}</dd>
            </div>
          )}
          {inv.tax && !inv.tax.inclusive && (inv.taxCents ?? 0) > 0 && (
            <div>
              <dt>
                {inv.tax.label} {inv.tax.rate}%
              </dt>
              <dd className="num">{formatMoney(inv.taxCents ?? 0, inv.currency)}</dd>
            </div>
          )}
          {(inv.creditedCents ?? 0) > 0 && (
            <div>
              <dt>Credit note</dt>
              <dd className="num">-{formatMoney(inv.creditedCents ?? 0, inv.currency)}</dd>
            </div>
          )}
          <div>
            <dt>Total{inv.tax?.inclusive && (inv.taxCents ?? 0) > 0 ? ` (incl. ${inv.tax.label} ${formatMoney(inv.taxCents ?? 0, inv.currency)})` : ''}</dt>
            <dd className="num">{formatMoney(inv.totalCents, inv.currency)}</dd>
          </div>
          {inv.paidCents > 0 && (
            <div>
              <dt>Paid</dt>
              <dd className="num">{formatMoney(inv.paidCents, inv.currency)}</dd>
            </div>
          )}
          {owing && (
            <div className="totals-due">
              <dt>To pay</dt>
              <dd className="num">{formatMoney(inv.pendingCents, inv.currency)}</dd>
            </div>
          )}
        </dl>
      </section>

      <div>
        <button className="btn btn-quiet" onClick={openPdf} disabled={pdfBusy}>
          <DownloadSimple size={18} weight="bold" aria-hidden="true" />
          {pdfBusy ? 'Preparing PDF' : 'Download PDF'}
        </button>
        {pdfError && <p className="form-error" role="alert">{pdfError}</p>}
      </div>
    </div>
  );
}
