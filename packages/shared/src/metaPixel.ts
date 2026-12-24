// Ad measurement for schools that advertise on Facebook/Instagram. We call Meta's image endpoint ourselves
// instead of loading its script: the script reads forms and page text (emails, phones, invoices), which
// must not happen on a student portal. Only what is built here is sent: event, package, amount, ad click id.

export type MetaEvent = 'PageView' | 'ViewContent' | 'CompleteRegistration' | 'InitiateCheckout' | 'Purchase';

export interface MetaEventInput {
  pixelId: string;
  event: MetaEvent;
  /** Origin and path only: never a query string (it can hold sign-in codes or checkout ids). */
  pageUrl: string;
  at: Date;
  /** Same id = same event, so Meta counts a repeat once. */
  eventId?: string;
  packageId?: string;
  valueCents?: number;
  currency?: string;
  /** Ad click and browser ids, in Meta's cookie formats. */
  fbc?: string | null;
  fbp?: string | null;
}

export const isPixelId = (id: unknown): id is string => typeof id === 'string' && /^\d{6,20}$/.test(id);

/** Meta's click id format, from the ?fbclid= an ad adds to its link. */
export function fbcFrom(search: string, at: Date): string | null {
  const id = /[?&]fbclid=([^&#]*)/.exec(search)?.[1];
  return id && /^[A-Za-z0-9_-]{10,500}$/.test(id) ? `fb.1.${at.getTime()}.${id}` : null;
}

/** The request that records one event, or null when the school has no valid pixel. */
export function metaEventUrl(e: MetaEventInput): string | null {
  if (!isPixelId(e.pixelId)) return null;
  const q: Record<string, string> = { id: e.pixelId, ev: e.event, dl: e.pageUrl.split(/[?#]/)[0]!, ts: String(e.at.getTime()), noscript: '1' };
  if (e.packageId) {
    q['cd[content_type]'] = 'product';
    q['cd[content_ids]'] = JSON.stringify([e.packageId]);
  }
  if (e.valueCents !== undefined) {
    q['cd[value]'] = (e.valueCents / 100).toFixed(2);
    q['cd[currency]'] = e.currency ?? 'SGD';
  }
  if (e.eventId) q.eid = e.eventId;
  if (e.fbc) q.fbc = e.fbc;
  if (e.fbp) q.fbp = e.fbp;
  return `https://www.facebook.com/tr?${Object.entries(q).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
}
