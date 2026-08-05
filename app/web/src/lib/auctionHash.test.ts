import { describe, it, expect } from 'vitest';
import { damlDecimal, hashOf, bidLine, canonicalBook, commitOf } from './auctionHash';

// These vectors were read out of the Daml interpreter itself (SDK 3.4.11) by asserting
// against a sentinel and reading the failure. If one of these breaks, the buyer's bid
// commitment no longer matches what SealedBid.Reveal recomputes, and reveals will fail
// on a sealed bid that can no longer be changed.
describe('daml parity', () => {
  it('hashes like Continuum.Document:hashOf', async () => {
    expect(await hashOf('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('renders decimals like Daml show', () => {
    expect(damlDecimal('0.96')).toBe('0.96');
    expect(damlDecimal('600000000.0')).toBe('600000000.0');
    // shapes the UI or JSON API might hand us, normalised to the Daml rendering
    expect(damlDecimal('0.960')).toBe('0.96');
    expect(damlDecimal('600000000')).toBe('600000000.0');
    expect(damlDecimal('0.9600000000')).toBe('0.96');
    expect(damlDecimal(0.96)).toBe('0.96');
  });

  it('rejects things that are not decimal literals', () => {
    expect(() => damlDecimal('1e6')).toThrow();
    expect(() => damlDecimal('')).toThrow();
  });
});

describe('canonicalBook', () => {
  const bids = [
    { buyer: 'Millbrook', pctOfNav: '0.94', capacity: '500000000.0' },
    { buyer: 'Northbeam', pctOfNav: '0.96', capacity: '600000000.0' },
    { buyer: 'Crestline', pctOfNav: '0.91', capacity: '250000000.0' },
  ];

  it('is independent of the order bids arrive in', () => {
    const reversed = [...bids].reverse();
    expect(canonicalBook('M1', bids)).toBe(canonicalBook('M1', reversed));
  });

  it('binds the deal id and every bid line', () => {
    expect(canonicalBook('M1', bids)).toBe(
      `M1#${['Crestline|0.91|250000000.0', 'Millbrook|0.94|500000000.0', 'Northbeam|0.96|600000000.0'].join(';')}`,
    );
  });

  it('changes when any single bid changes', async () => {
    const bumped = bids.map((b) =>
      b.buyer === 'Crestline' ? { ...b, pctOfNav: '0.92' } : b,
    );
    expect(canonicalBook('M1', bumped)).not.toBe(canonicalBook('M1', bids));
  });
});

describe('commitOf', () => {
  it('binds buyer, price, capacity and salt', async () => {
    const base = await commitOf('M1', 'Northbeam', '0.96', '600000000.0', 's1');
    expect(await commitOf('M1', 'Northbeam', '0.96', '600000000.0', 's1')).toBe(base);
    // a different price under the same salt must not collide -- otherwise a buyer
    // could substitute its bid after the window closed
    expect(await commitOf('M1', 'Northbeam', '0.97', '600000000.0', 's1')).not.toBe(base);
    expect(await commitOf('M1', 'Northbeam', '0.96', '600000000.0', 's2')).not.toBe(base);
    expect(await commitOf('M2', 'Northbeam', '0.96', '600000000.0', 's1')).not.toBe(base);
  });

  it('normalises the decimal rendering before hashing', async () => {
    expect(await commitOf('M1', 'N', '0.960', '600000000', 's')).toBe(
      await commitOf('M1', 'N', '0.96', '600000000.0', 's'),
    );
  });

  it('uses the same line format as bidLine', () => {
    expect(bidLine('N', '0.96', '600000000')).toBe('N|0.96|600000000.0');
  });
});
