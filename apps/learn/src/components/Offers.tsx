// Packages on special offer (featured), on the sign-in page and Home. Readable before sign-in; the card
// goes to /buy/:id, which opens sign-up first when needed. It disappears after the offer's last day.
import { ArrowRight } from '@phosphor-icons/react';
import { collection, query, where } from 'firebase/firestore';
import { Link } from 'react-router';
import { formatMoney, percentOff, saleEnded, type PackageSale } from '@lessonkaki/shared';
import { db } from '../firebase';
import { useQuery } from '../hooks';

interface Offer {
  name: string;
  sessions: number;
  priceCents: number;
  sale?: PackageSale | null;
}

/** "Fri 25 Dec" for a wall date. */
export const saleDay = (date: string) =>
  new Intl.DateTimeFormat('en-SG', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T00:00:00Z`));

export function OfferCards({ schoolId, timeZone = 'Asia/Singapore', className }: { schoolId: string | null; timeZone?: string; className?: string }) {
  const offers = useQuery<Offer>(schoolId ? `offers:${schoolId}` : null, () =>
    query(collection(db, 'schools', schoolId!, 'packages'), where('featured', '==', true), where('sellsOnline', '==', true), where('active', '==', true)),
  );
  const open = offers.data.filter((o) => !saleEnded(o.sale, timeZone));
  if (open.length === 0) return null;
  return (
    <section className={className} aria-label="Special offers">
      {open.map((o) => {
        const off = percentOff(o.priceCents, o.sale);
        return (
          <Link key={o.id} to={`/buy/${o.id}`} className="offer">
            <span className="offer-name">{o.name}</span>
            <span className="offer-price">
              {formatMoney(o.priceCents)}
              {off && <s>{formatMoney(o.sale!.usualPriceCents!)}</s>}
            </span>
            <span className="offer-foot">
              <span>
                {o.sessions} {o.sessions === 1 ? 'lesson' : 'lessons'}
                {off ? `, ${off}% off` : ''}
                {o.sale?.until ? `. Ends ${saleDay(o.sale.until)}` : ''}
              </span>
              <ArrowRight size={20} weight="bold" aria-hidden="true" />
            </span>
          </Link>
        );
      })}
    </section>
  );
}
