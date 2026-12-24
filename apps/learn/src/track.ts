// Sends sale-page visits, sign-ups and purchases to the school's Meta pixel (profile.metaPixelId), if it has one.
import { useEffect } from 'react';
import { fbcFrom, metaEventUrl, type MetaEventInput } from '@lessonkaki/shared';
import type { Profile } from './types';

const FBC_KEY = 'lk.learn.fbc';
const SENT_KEY = 'lk.learn.purchaseSent';
const FBC_DAYS = 90; // Meta's own lifetime for a click id

/** Keep the ad's click id: signing up and paying both leave the page that carried it. */
export function rememberAdClick() {
  try {
    const fbc = fbcFrom(window.location.search, new Date());
    if (fbc) window.localStorage.setItem(FBC_KEY, fbc);
  } catch {
    // storage blocked: the visit still counts, just not matched to the ad
  }
}

const cookie = (name: string) => document.cookie.split('; ').find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;

function adClick(): string | null {
  try {
    const own = window.localStorage.getItem(FBC_KEY);
    if (own && Date.now() - Number(own.split('.')[2]) < FBC_DAYS * 86_400_000) return own;
  } catch {
    // storage blocked
  }
  return cookie('_fbc'); // set by the school's main website when the ad led there first
}

type Details = Pick<MetaEventInput, 'packageId' | 'valueCents' | 'currency' | 'eventId'>;

export function track(profile: Profile | null | undefined, event: MetaEventInput['event'], details: Details = {}, path = window.location.pathname) {
  if (!profile?.metaPixelId) return;
  try {
    const url = metaEventUrl({ ...details, pixelId: profile.metaPixelId, event, pageUrl: window.location.origin + path, at: new Date(), fbc: adClick(), fbp: cookie('_fbp') });
    if (url) new Image().src = url;
  } catch {
    // measuring must never get in the way of buying
  }
}

const viewed = new Set<string>();

/** One visit to a package's sale page; signing up on the way there is part of the same visit. */
export function useTrackPackageView(profile: Profile | null | undefined, packageId: string | null) {
  useEffect(() => {
    if (!profile?.metaPixelId || !packageId || viewed.has(packageId)) return;
    viewed.add(packageId);
    const path = `/buy/${packageId}`;
    track(profile, 'PageView', {}, path);
    track(profile, 'ViewContent', { packageId }, path);
  }, [profile, packageId]);
}

/** A paid checkout, once: reloading the "Payment received" page must not count it again. */
export function trackPurchase(profile: Profile | null | undefined, checkout: { id: string; packageId?: string; amountCents?: number; currency?: string }) {
  if (!profile?.metaPixelId) return;
  try {
    if (window.localStorage.getItem(SENT_KEY) === checkout.id) return;
    window.localStorage.setItem(SENT_KEY, checkout.id);
  } catch {
    // storage blocked: Meta still drops repeats by event id
  }
  track(profile, 'Purchase', { packageId: checkout.packageId, valueCents: checkout.amountCents, currency: checkout.currency, eventId: `purchase.${checkout.id}` });
}
