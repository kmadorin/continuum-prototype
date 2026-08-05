import { describe, it, expect } from 'vitest';
import { commitOf as ledgerCommitOf, tabulationHash as ledgerTabulationHash } from './ledger';
import {
  commitOf as clientCommitOf,
  tabulationHash as clientTabulationHash,
} from '../src/lib/auctionHash';

// There are three implementations of this hashing: the Daml (authoritative), the
// browser client (crypto.subtle, async) and the FakeLedger (node createHash, sync).
// They must agree exactly or a buyer files a commitment it can never reveal against —
// and that failure surfaces LATE, at reveal time, on a bid already sealed.
//
// The Daml-derived vector below was read out of the interpreter (SDK 3.4.11):
//   hashOf "abc" == ba7816bf...15ad, which is plain sha256(utf8("abc")).
// `sha256 : BytesHex -> BytesHex` hashes the bytes the hex string DENOTES, so the
// `toHex` in `hashOf t = sha256 (toHex t)` round-trips away. Implementing it as
// "sha256 of the hex text" instead yields 86900f25... and silently breaks reveals.
describe('client / FakeLedger hash parity', () => {
  const dealId = 'M1';
  const book = [
    { buyer: 'Northbeam', pctOfNav: '0.96', capacity: '600000000.0' },
    { buyer: 'Millbrook', pctOfNav: '0.94', capacity: '500000000.0' },
    { buyer: 'Crestline', pctOfNav: '0.91', capacity: '250000000.0' },
  ];

  it('agrees on the bid commitment', async () => {
    for (const b of book) {
      const salt = `salt-${b.buyer}`;
      expect(await clientCommitOf(dealId, b.buyer, b.pctOfNav, b.capacity, salt)).toBe(
        ledgerCommitOf(dealId, b.buyer, b.pctOfNav, b.capacity, salt),
      );
    }
  });

  it('agrees on the tabulation digest, in any order', async () => {
    expect(await clientTabulationHash(dealId, book)).toBe(
      ledgerTabulationHash(dealId, book),
    );
    expect(await clientTabulationHash(dealId, [...book].reverse())).toBe(
      ledgerTabulationHash(dealId, book),
    );
  });

  it('agrees after decimal normalisation', async () => {
    // '600000000' and '0.960' are the shapes a form or the JSON API can hand us;
    // Daml renders both minimally, so both sides must normalise identically.
    expect(await clientCommitOf(dealId, 'N', '0.960', '600000000', 's')).toBe(
      ledgerCommitOf(dealId, 'N', '0.96', '600000000.0', 's'),
    );
  });

  it('still matches the Daml-derived vector for hashOf', async () => {
    // commitOf("", "", ...) is not meaningful on its own; this pins the primitive.
    const { hashOf } = await import('../src/lib/auctionHash');
    expect(await hashOf('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
