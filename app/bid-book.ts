// app/bid-book.ts — the three finalists and the bids they open with.
//
// ONE definition, imported by the web app, the devnet driver and the fixture generator.
// It lived in three places and every copy carried a hand-maintained "these must not
// drift" comment, which is the tell that it wanted to be a module: the pct/cap strings
// are hashed VERBATIM into each bid's commitment and into the certificate's tabulation
// digest, so a divergence between copies does not fail loudly — it fails at reveal, on a
// bid already sealed and unchangeable.
//
// Framework-free on purpose (no React, no node:crypto) so scripts and the browser can
// both import it, in the same spirit as custody/docs/hashes.ts.
//
// The strings are EXACTLY Daml's `show` rendering of a Decimal: minimal digits, with at
// least one after the point (`0.96`, `600000000.0`). Anything else changes the hash.
//
// Northbeam is priced at the demo's clearing price on purpose: it wins, so the DERIVED
// price lands on 0.96 and every settlement figure downstream is unchanged. The other two
// exist so the bid count, the spread and the selection are real rather than decorative —
// CFA Institute's stylised process narrows ~25 interested parties to three finalists who
// bid to win the LEAD, whose price then applies uniformly to the syndicate.

/** Seats that may file a bid, in book order (lead first). */
export const BIDDER_ROLES = ['buyer', 'buyerB', 'buyerC'] as const;
export type BidderRole = (typeof BIDDER_ROLES)[number];

export type BidBookEntry = {
  /** Display name of the institution behind the seat. */
  name: string;
  /** % of reference NAV, in Daml `show` form. */
  pctOfNav: string;
  /** Commitment ceiling in dollars, in Daml `show` form. */
  capacity: string;
};

export const BID_BOOK: Record<BidderRole, BidBookEntry> = {
  buyer: { name: 'Northbeam', pctOfNav: '0.96', capacity: '600000000.0' },
  buyerB: { name: 'Millbrook', pctOfNav: '0.94', capacity: '500000000.0' },
  buyerC: { name: 'Crestline', pctOfNav: '0.91', capacity: '250000000.0' },
};

/** The book in order, for drivers that iterate it. */
export const BID_BOOK_LIST: ReadonlyArray<BidBookEntry & { role: BidderRole }> =
  BIDDER_ROLES.map((role) => ({ role, ...BID_BOOK[role] }));

/** The seat whose bid the derived clearing price should land on. */
export const LEAD_ROLE: BidderRole = 'buyer';
