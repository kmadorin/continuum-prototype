// Client-side mirror of the auction hashing in
// continuum-daml/contracts/daml/Continuum/Auction.daml.
//
// These MUST agree byte for byte with the Daml, because a buyer computes its bid
// commitment here and the ledger re-computes it inside `SealedBid.Reveal`. A mismatch
// does not fail loudly at bid time — it fails much later, at reveal, with the bid
// already sealed. Hence the empirically-verified notes below.
//
// Verified against the Daml interpreter (SDK 3.4.11):
//   hashOf "abc" == ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
// which is exactly sha256(utf8("abc")). Daml defines `hashOf t = sha256 (toHex t)`,
// but `sha256 : BytesHex -> BytesHex` hashes the BYTES the hex string denotes, so the
// toHex round-trips away. Do not "fix" this by hashing the hex text.
//
//   show (0.96 : Decimal)       == "0.96"
//   show (600000000.0 : Decimal) == "600000000.0"
// i.e. minimal digits, but always at least one place after the point.

/** Render a decimal string exactly as Daml's `show` renders a Decimal. */
export function damlDecimal(v: string | number): string {
  const s = typeof v === 'number' ? String(v) : v.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal literal: ${s}`);
  const neg = s.startsWith('-');
  const [intPartRaw, fracRaw = ''] = (neg ? s.slice(1) : s).split('.');
  const intPart = intPartRaw.replace(/^0+(?=\d)/, '');
  const frac = fracRaw.replace(/0+$/, '');
  return `${neg ? '-' : ''}${intPart}.${frac === '' ? '0' : frac}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Continuum.Auction:hashOf */
export const hashOf = (text: string): Promise<string> => sha256Hex(text);

/** Continuum.Auction:bidLine */
export const bidLine = (buyer: string, pctOfNav: string, capacity: string): string =>
  `${buyer}|${damlDecimal(pctOfNav)}|${damlDecimal(capacity)}`;

/**
 * Continuum.Auction:commitOf — the salted commitment a buyer files before the
 * deadline. The salt matters: prices live on a small grid, so an unsalted digest
 * would be brute-forceable by the gp/lpac who observe the marker.
 */
export const commitOf = (
  dealId: string,
  buyer: string,
  pctOfNav: string,
  capacity: string,
  salt: string,
): Promise<string> =>
  hashOf(`${dealId}|${bidLine(buyer, pctOfNav, capacity)}|${salt}`);

/**
 * Continuum.Auction:canonicalBook — deterministic and order-independent, so the GP
 * and any later verifier digest the same tape regardless of contract ordering.
 */
export const canonicalBook = (
  dealId: string,
  bids: { buyer: string; pctOfNav: string; capacity: string }[],
): string =>
  `${dealId}#${bids
    .map((b) => bidLine(b.buyer, b.pctOfNav, b.capacity))
    .sort()
    .join(';')}`;

/** Continuum.Auction:tabulationHash */
export const tabulationHash = (
  dealId: string,
  bids: { buyer: string; pctOfNav: string; capacity: string }[],
): Promise<string> => hashOf(canonicalBook(dealId, bids));

/**
 * A bid salt. Kept in the buyer's own browser between filing and reveal — losing it
 * means the bid cannot be revealed, so it is stored alongside the deal id.
 */
export const newSalt = (): string => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
};
