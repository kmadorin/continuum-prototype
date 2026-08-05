// The three fidelity guarantees the FakeLedger makes about money:
//   1. rounding is Daml's rounding — `round : Decimal -> Int` is half AWAY from
//      zero (measured in the interpreter: round [2.5, 3.5, -2.5] == [3, 4, -3]),
//      which agrees with Math.round for every non-negative amount and differs
//      only at negative midpoints;
//   2. allocation runs on exact scale-10 integers, so conservation is equality,
//      not epsilon-closeness, even where float math would drift;
//   3. template `ensure` clauses fire on create, so a contract a real ledger
//      would refuse (e.g. the GP bidding on its own deal) is refused here too.
import { describe, expect, it } from 'vitest';
import { FakeLedger, allocateBuyersExact, divScaled, fromScaled, mulScaled, roundDollar, toScaled } from './ledger';

// The residue case below mirrors Test/Auction.daml `roundingResidueGoesToTheLead`,
// which PASSES on the real interpreter with exactly these numbers. Rounding mode is the
// likeliest thing to drift silently between the sandbox and the ledger: it changes no
// shape and breaks no type — it only shows up as money landing in the wrong place.
describe('roundDollar — Daml round, ties away from zero', () => {
  it('matches the interpreter-measured vector, both signs', () => {
    // map roundDollar [2.5, 3.5, -2.5, -3.5, 0.5, 1.5] == [3, 4, -3, -4, 1, 2]
    expect(roundDollar(2.5)).toBe(3);
    expect(roundDollar(3.5)).toBe(4);
    expect(roundDollar(-2.5)).toBe(-3); // NOT -2 (half-to-even and raw Math.round both get this wrong)
    expect(roundDollar(-3.5)).toBe(-4);
    expect(roundDollar(0.5)).toBe(1);
    expect(roundDollar(1.5)).toBe(2);
  });
  it('is plain nearest away from the midpoint', () => {
    expect(roundDollar(2.4999)).toBe(2);
    expect(roundDollar(2.5001)).toBe(3);
    expect(roundDollar(-2.501)).toBe(-3);
  });
});

describe('mulScaled / divScaled — Daml-LF numeric primitives, ties to EVEN', () => {
  // Daml uses TWO rounding rules: `round : Decimal -> Int` is half-away (above),
  // but MUL_NUMERIC / DIV_NUMERIC break 10th-digit ties half-to-EVEN. All three
  // vectors measured in the interpreter — a tie here never occurs with the demo's
  // numbers, so this test is the only thing standing between us and a silent $1
  // divergence on some future book.
  it('matches the interpreter on 10th-digit ties and truncation', () => {
    // 0.0000000001 * 0.5 == 0.0 (half-away would give 0.0000000001)
    expect(mulScaled(toScaled('0.0000000001'), toScaled('0.5'))).toBe(0n);
    // 0.0000000003 * 0.5 == 0.0000000002 (tie to the even digit)
    expect(fromScaled(mulScaled(toScaled('0.0000000003'), toScaled('0.5')))).toBe('0.0000000002');
    // 1.0 / 2048.0 == 0.0004882812 (0.00048828125 rounds to ...12, not ...13)
    expect(fromScaled(divScaled(toScaled('1.0'), toScaled('2048.0')))).toBe('0.0004882812');
  });
});

describe('scaled Decimal round-trip — Daml `show` normalization', () => {
  it('renders minimally with at least one fractional digit', () => {
    expect(fromScaled(toScaled('0.960'))).toBe('0.96');
    expect(fromScaled(toScaled('600000000'))).toBe('600000000.0');
    expect(fromScaled(toScaled('0.9600000000'))).toBe('0.96');
    expect(fromScaled(toScaled('-2.50'))).toBe('-2.5');
  });
});

describe('allocateBuyersExact — exact conservation where floats would drift', () => {
  it('mirrors Test/Auction.daml roundingResidueGoesToTheLead exactly', () => {
    // Straight from the ledger: pool 6,000,001; lead cap 1,000,000; two syndicate
    // members at 3,000,000. Overflow 5,000,001, ratio exactly 0.5, so each fill is
    // roundDollar(2,500,000.5) = 2,500,001 (ties AWAY from zero) — together they
    // overshoot by 1 and the lead absorbs the NEGATIVE residue down to 999,999.
    const sellPool = toScaled('6000001.0');
    const fills = allocateBuyersExact(toScaled('0.9'), sellPool, [
      { party: 'lead', capacity: toScaled('1000000.0'), isLead: true },
      { party: 'synA', capacity: toScaled('3000000.0'), isLead: false },
      { party: 'synB', capacity: toScaled('3000000.0'), isLead: false },
    ]);
    const byParty = Object.fromEntries(fills.map((f) => [f.party, f]));
    expect(fromScaled(byParty.synA!.navFilled)).toBe('2500001.0');
    expect(fromScaled(byParty.synB!.navFilled)).toBe('2500001.0');
    expect(fromScaled(byParty.lead!.navFilled)).toBe('999999.0');
    expect(fills.reduce((s, f) => s + f.navFilled, 0n)).toBe(sellPool);
  });

  it('a 3-way pro-rata split on a repeating fraction conserves the pool exactly', () => {
    // overflow 1,000,000 split 3 ways: each ratio is 1/3, which has no finite
    // representation — the ledger's ÷ rounds it at 10 dp (0.3333333333), fills
    // each syndicate at 333,333 and pushes the $1 residue to the lead.
    const clearing = toScaled('0.96');
    const sellPool = toScaled('4000000.0');
    const fills = allocateBuyersExact(clearing, sellPool, [
      { party: 'lead', capacity: toScaled('3000000.0'), isLead: true },
      { party: 'synA', capacity: toScaled('1000000.0'), isLead: false },
      { party: 'synB', capacity: toScaled('1000000.0'), isLead: false },
      { party: 'synC', capacity: toScaled('1000000.0'), isLead: false },
    ]);
    const byParty = Object.fromEntries(fills.map((f) => [f.party, f]));
    expect(fromScaled(byParty.synA!.navFilled)).toBe('333333.0');
    expect(fromScaled(byParty.synA!.units)).toBe('320000.0'); // round(0.96 × 333333)
    expect(fromScaled(byParty.lead!.navFilled)).toBe('3000001.0'); // 3,000,000 + residue
    expect(fromScaled(byParty.lead!.units)).toBe('2880001.0'); // round(2,880,000.96)
    // conservation is EXACT BigInt equality — the on-ledger assert, no epsilon
    expect(fills.reduce((s, f) => s + f.navFilled, 0n)).toBe(sellPool);
  });
});

describe('ensure clauses fire on bare creates', () => {
  const create = (templateId: string, createArguments: Record<string, unknown>) => ({
    CreateCommand: { templateId, createArguments },
  });

  it('rejects a SealedBid where the buyer IS the gp (self-dealing guard, matrix 8.11)', () => {
    const ledger = new FakeLedger();
    expect(() =>
      ledger.submit('gp::1', [
        create('#continuum-contracts:Continuum.Auction:SealedBid', {
          gp: 'gp::1', buyer: 'gp::1', dealId: 'M1', pctOfNav: '0.96', capacity: '1000000.0', salt: 's',
        }),
      ]),
    ).toThrow(/precondition/);
    // and the reject aborted the whole submit: nothing was created
    expect(ledger.activeContracts('gp::1')).toHaveLength(0);
  });

  it('accepts the same bid from a real buyer', () => {
    const ledger = new FakeLedger();
    ledger.submit('buyer::1', [
      create('#continuum-contracts:Continuum.Auction:SealedBid', {
        gp: 'gp::1', buyer: 'buyer::1', dealId: 'M1', pctOfNav: '0.96', capacity: '1000000.0', salt: 's',
      }),
    ]);
    expect(ledger.activeContracts('buyer::1')).toHaveLength(1);
  });

  it('rejects a zero-amount RegistryHolding and an off-price PurchaseAgreement', () => {
    const ledger = new FakeLedger();
    expect(() =>
      ledger.submit('admin::1', [
        create('#continuum-contracts:Continuum.Registry:RegistryHolding', {
          admin: 'admin::1', owner: 'lp::1', instId: 'MERIDIAN-CV-I', amount: '0.0', locked: false, meta_: {},
        }),
      ]),
    ).toThrow(/precondition/);
    expect(() =>
      ledger.submit('gp::1', [
        create('#continuum-contracts:Continuum.Issuance:PurchaseAgreement', {
          // ensure price == roundDollar (clearingPct × refNav): 0.96 × 52,000,000 = 49,920,000
          oldFund: 'gp::1', vehicle: 'gp::1', dealId: 'M1', clearingPct: '0.96', refNav: '52000000.0', price: '49920001.0',
        }),
      ]),
    ).toThrow(/precondition/);
  });
});
