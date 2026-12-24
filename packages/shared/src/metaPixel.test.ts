import { describe, expect, it } from 'vitest';
import { fbcFrom, metaEventUrl } from './metaPixel';

const at = new Date('2026-12-24T07:00:00Z');
const base = { pixelId: '298236993076572', event: 'Purchase', pageUrl: 'https://learn.example.sg/book', at } as const;

describe('metaEventUrl', () => {
  it('sends the package, amount and ad click', () => {
    const url = metaEventUrl({ ...base, packageId: 'xmas', valueCents: 15000, currency: 'SGD', eventId: 'purchase.c1', fbc: 'fb.1.1.abc' })!;
    const q = Object.fromEntries(url.split('?')[1]!.split('&').map((kv) => kv.split('=').map(decodeURIComponent)));
    expect(q).toMatchObject({
      id: base.pixelId, ev: 'Purchase', 'cd[content_ids]': '["xmas"]', 'cd[value]': '150.00', 'cd[currency]': 'SGD', eid: 'purchase.c1', fbc: 'fb.1.1.abc',
    });
  });
  it('never sends the query string or hash, which can hold sign-in codes', () => {
    const url = metaEventUrl({ ...base, pageUrl: 'https://learn.example.sg/finish-signin?oobCode=SECRET&email=a@b.c#SECRET' })!;
    expect(url).not.toContain('SECRET');
    expect(url).not.toContain('a%40b.c');
  });
  it('sends nothing without a valid pixel', () => {
    for (const pixelId of ['', 'abc', '1&ev=x']) expect(metaEventUrl({ ...base, pixelId })).toBeNull();
  });
});

describe('fbcFrom', () => {
  it('keeps a click id in Meta format', () => expect(fbcFrom('?fbclid=IwAR0abc_DEF-123', at)).toBe(`fb.1.${at.getTime()}.IwAR0abc_DEF-123`));
  it('ignores a missing or odd one', () => {
    expect(fbcFrom('?a=1', at)).toBeNull();
    expect(fbcFrom('?fbclid=<script>alert(1)', at)).toBeNull();
  });
});
