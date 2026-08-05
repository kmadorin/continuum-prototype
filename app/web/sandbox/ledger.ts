// The fake ledger — an in-memory, append-only contract store with Canton's privacy
// projection, the Daml semantics the close ceremony depends on, and JSON Ledger API v2
// response shapes. It exists so the UI can be driven end-to-end with no devnet, no keys
// and no shared state.
//
// WHAT IT REPRODUCES (faithfully, from continuum-daml/contracts/daml/Continuum/):
//   - the projection: signatories + observers per template, so a SealedBid stays blind to
//     the GP and its peers, an LPElection stays blind to everyone but its LP, and the
//     FairnessDisclosure reaches only the LPAC/regulator. This is the product; a mock that
//     shows everyone everything would misrepresent it in every screenshot.
//   - the choices the UI issues, including the atomic Close: the antecedent-DAG gate
//     (ValidateIssuance), unit conservation against the PSA price, the pre-signed transfer
//     legs, the burns, and the two disclosures. A nested failure aborts the whole submit.
//   - controllers: exercising a choice you don't control fails, as on-ledger.
//
// WHAT IT IS NOT: the contracts. Real authorization comes from real signatures against a
// real synchronizer. A green run here says the UI wiring is right — never that the
// contracts are. That is what the Daml tests and the devnet close are for.
import { createHash } from 'node:crypto';
import type { ActiveContract, JsCommand } from '../../ledger-client/src/types';

type Contract = {
  contractId: string;
  templateId: string;
  args: Record<string, any>;
  signatories: string[];
  observers: string[];
  /** Set when archived: the contract leaves the ACS but stays in the history. */
  archivedBy?: string;
};

type EventNode =
  | { kind: 'created'; contract: Contract }
  | {
      kind: 'exercised';
      contractId: string;
      templateId: string;
      choice: string;
      actingParty: string;
      consuming: boolean;
      witnesses: string[];
    };

type Update = { updateId: string; offset: number; recordTime: string; events: EventNode[] };

/** `#continuum-contracts:Continuum.Deal:ContinuationDeal` → `Continuum.Deal:ContinuationDeal`. */
const entityOf = (templateId: string): string => templateId.split(':').slice(1).join(':');
const shortOf = (templateId: string): string => entityOf(templateId).split(':')[1] ?? 'contract';

const P = '#continuum-contracts';
const T = {
  deal: `${P}:Continuum.Deal:ContinuationDeal`,
  disclosure: `${P}:Continuum.Deal:FairnessDisclosure`,
  receipt: `${P}:Continuum.Deal:SettlementReceipt`,
  holding: `${P}:Continuum.Registry:RegistryHolding`,
  alloc: `${P}:Continuum.Registry:RegistryAllocation`,
  execDeleg: `${P}:Continuum.Registry:ExecDelegation`,
  interest: `${P}:Continuum.Participation:OldFundInterest`,
  accPart: `${P}:Continuum.Participation:AcceptedParticipation`,
  consent: `${P}:Continuum.Consent:LPACConsent`,
  solicitation: `${P}:Continuum.Auction:Solicitation`,
  bidFiled: `${P}:Continuum.Auction:BidFiled`,
  revealedBid: `${P}:Continuum.Auction:RevealedBid`,
  bookSeal: `${P}:Continuum.Auction:BookSealProposal`,
  sealedBook: `${P}:Continuum.Auction:SealedBook`,
  bookAttest: `${P}:Continuum.Auction:BookAttestation`,
  revealInvite: `${P}:Continuum.Auction:RevealInvite`,
  cert: `${P}:Continuum.Auction:AuctionCertificate`,
  ticket: `${P}:Continuum.Auction:AllocationTicket`,
  buyerAlloc: `${P}:Continuum.Auction:BuyerAllocation`,
} as const;

/** Registry.daml pins the CV instrument id as a constant. */
const UNIT_ID = 'MERIDIAN-CV-I';
/**
 * Close sums the legs whose instrument is the CV unit. On-ledger that test is
 * `iid == unitId` against the hardcoded constant; the demo epoch (Reset) mints
 * `MERIDIAN-CV-I-2`, `-3`… so a literal reproduction would make every post-reset close
 * fail the conservation assert. The sandbox matches the epoch-suffixed ids too, so Reset
 * stays usable for UI work. (Worth checking upstream: on devnet, a close after Reset
 * looks like it would abort.)
 */
const isUnit = (instId: string): boolean => instId === UNIT_ID || instId.startsWith(`${UNIT_ID}-`);

const num = (v: unknown): number => Number(v ?? 0);
/** `subDate a b` — whole days between two ISO dates. */
const subDate = (a: string, b: string): number =>
  Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

const fail = (msg: string): never => {
  throw new Error(msg);
};
const assert = (cond: unknown, msg: string): void => {
  if (!cond) fail(msg);
};

// ── exact Decimal arithmetic ─────────────────────────────────────────────────────
// A Daml Decimal is Numeric 10: fixed-point, 10 fractional digits. IEEE floats cannot
// represent those values, so every assert that decides pass/fail on money runs on
// scale-10 BigInts instead — the same arithmetic the ledger does, with no epsilon.
// Two DIFFERENT rounding rules apply, and mixing them up changes fills by $1:
//   • `round : Decimal -> Int` (Clearing.daml roundDollar) is half-AWAY-FROM-ZERO —
//     measured in the interpreter: round [2.5, 3.5, -2.5] == [3, 4, -3];
//   • the ×/÷ primitives round ties at the 10th digit half-to-EVEN (Daml-LF
//     MUL_NUMERIC / DIV_NUMERIC, BigDecimal HALF_EVEN in the engine).
const SCALE = 10_000_000_000n; // 10^10
/** Parse a Daml Decimal (wire string or number) to a scale-10 BigInt. */
const toScaled = (v: unknown): bigint => {
  const s = String(v ?? 0).trim();
  const m = /^(-?)(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) return fail(`not a decimal literal: ${s}`);
  const n = BigInt(m[2]!) * SCALE + BigInt(`${m[3] ?? ''}0000000000`.slice(0, 10));
  return m[1] === '-' ? -n : n;
};
/** Render a scale-10 BigInt exactly as Daml's `show`: minimal digits, at least one after the point. */
const fromScaled = (n: bigint): string => {
  const abs = n < 0n ? -n : n;
  const frac = (abs % SCALE).toString().padStart(10, '0').replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${abs / SCALE}.${frac || '0'}`;
};
/** Rounded division, ties to even — the Daml-LF numeric ×/÷ tie-break. */
const divHalfEven = (n: bigint, d: bigint): bigint => {
  const neg = n < 0n !== d < 0n;
  const na = n < 0n ? -n : n;
  const da = d < 0n ? -d : d;
  let q = na / da;
  const twice = (na % da) * 2n;
  if (twice > da || (twice === da && q % 2n === 1n)) q += 1n;
  return neg ? -q : q;
};
/** Rounded division, ties away from zero — Daml's `round : Decimal -> Int`. */
const divHalfAway = (n: bigint, d: bigint): bigint => {
  const neg = n < 0n !== d < 0n;
  const na = n < 0n ? -n : n;
  const da = d < 0n ? -d : d;
  const q = na / da + ((na % da) * 2n >= da ? 1n : 0n);
  return neg ? -q : q;
};
/** Decimal multiply / divide at scale 10, as the ledger's numeric primitives do it. */
const mulScaled = (a: bigint, b: bigint): bigint => divHalfEven(a * b, SCALE);
const divScaled = (a: bigint, b: bigint): bigint => divHalfEven(a * SCALE, b);
/** Clearing.daml `roundDollar` on a scaled Decimal: whole dollars, ties AWAY from zero. */
const roundScaled = (n: bigint): bigint => divHalfAway(n, SCALE) * SCALE;
/**
 * Daml `round` on a float, for callers still in float-land: nearest integer, ties
 * away from zero — round 2.5 = 3, round (-2.5) = -3. Math.round matches for every
 * non-negative value; the sign flip covers negative midpoints too.
 */
const roundDollar = (n: number): number => (n < 0 ? -Math.round(-n) : Math.round(n));

// ── auction hashing — must byte-match Continuum/Auction.daml ─────────────────────
// Daml: `hashOf t = sha256 (toHex t)`, i.e. sha256 over the UTF-8 bytes of the text,
// hex-encoded lowercase — exactly node's createHash('sha256').update(t).digest('hex').
const hashOf = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
/**
 * Daml's `show` on a Decimal renders minimally with at least one fractional digit
 * (`0.96`, not `0.9600000000`; `12000000.0`, not `12000000`). The scaled round-trip
 * normalizes any wire shape to exactly that, with no float in the path.
 */
const showDec = (v: unknown): string => fromScaled(toScaled(v));
/** One line of the bid tape — `bidLine` in Continuum/Auction.daml. */
const bidLine = (buyer: string, pct: unknown, cap: unknown): string =>
  `${buyer}|${showDec(pct)}|${showDec(cap)}`;
/**
 * `canonicalBook` + `tabulationHash` from Continuum/Auction.daml: the digest is
 * order-independent because the lines are sorted (Daml `sort` on Text is code-point
 * order — same as JS default sort for these ASCII party ids).
 */
const tabulationHash = (dealId: string, bids: Array<{ buyer: string; pctOfNav: unknown; capacity: unknown }>): string =>
  hashOf(`${dealId}#${bids.map((b) => bidLine(b.buyer, b.pctOfNav, b.capacity)).sort().join(';')}`);
/** `commitOf` from Continuum/Auction.daml — the salted per-bid commitment. */
const commitOf = (dealId: string, buyer: string, pct: unknown, cap: unknown, salt: string): string =>
  hashOf(`${dealId}|${bidLine(buyer, pct, cap)}|${salt}`);

// ── buyer allocation — Continuum/Clearing.daml allocateBuyersExact ──────────────
// All values are scale-10 BigInts. The order of operations mirrors the Daml exactly:
// `roundDollar (overflow * (c.capacity / synCap))` — divide (rounded to 10 dp), then
// multiply (rounded to 10 dp), then round to whole dollars — so the fills are
// bit-identical to the ledger's, and conservation is EXACT, not epsilon-close.
type BuyerCommit = { party: string; capacity: bigint; isLead: boolean };
type BuyerFill = { party: string; navFilled: bigint; units: bigint };
/** Lead filled first to capacity, syndicate pro-rata on the overflow, rounding residue to the lead. */
function allocateBuyersExact(clearing: bigint, sellPool: bigint, commits: BuyerCommit[]): BuyerFill[] {
  const minB = (a: bigint, b: bigint): bigint => (a < b ? a : b);
  const leadFill = commits.filter((c) => c.isLead).reduce((s, c) => s + minB(c.capacity, sellPool), 0n);
  const overflow = sellPool > leadFill ? sellPool - leadFill : 0n;
  const synCap = commits.filter((c) => !c.isLead).reduce((s, c) => s + c.capacity, 0n);
  const fillOf = (c: BuyerCommit): bigint =>
    c.isLead ? minB(c.capacity, sellPool) : synCap > 0n ? roundScaled(mulScaled(overflow, divScaled(c.capacity, synCap))) : 0n;
  const fills = commits.map((c) => {
    const nav = fillOf(c);
    return { party: c.party, navFilled: nav, units: roundScaled(mulScaled(clearing, nav)) };
  });
  const residue = sellPool - fills.reduce((s, f) => s + f.navFilled, 0n);
  const lead = commits.find((c) => c.isLead)?.party;
  return fills.map((f) =>
    f.party === lead
      ? { party: f.party, navFilled: f.navFilled + residue, units: roundScaled(mulScaled(clearing, f.navFilled + residue)) }
      : f,
  );
}

/** signatory / observer clauses, verbatim from the Daml. This IS the privacy model. */
function projectionOf(templateId: string, a: Record<string, any>, submitter: string): Pick<Contract, 'signatories' | 'observers'> {
  const parties = (...xs: unknown[]): string[] => [
    ...new Set(xs.flat().filter((x): x is string => typeof x === 'string' && x.length > 0)),
  ];
  const proj = (sig: unknown[], obs: unknown[] = []) => ({
    signatories: parties(...sig),
    observers: parties(...obs).filter((o) => !parties(...sig).includes(o)),
  });

  switch (entityOf(templateId)) {
    // Deal
    case 'Continuum.Deal:ContinuationDeal':
      return proj([a.gp, a.vehicle], [a.room ?? [], a.regulator, a.lpac]);
    case 'Continuum.Deal:FairnessDisclosure':
      return proj([a.gp], [a.lpac, a.regulator]);
    case 'Continuum.Deal:SettlementReceipt':
      return proj([a.gp], [a.room ?? []]);
    // Auction — the sealed bid has NO observers: blind to peers AND to the GP.
    case 'Continuum.Auction:Solicitation':
      return proj([a.gp], [a.lpac, a.finalists ?? []]);
    case 'Continuum.Auction:SealedBid':
      return proj([a.buyer]);
    case 'Continuum.Auction:BidFiled':
      return proj([a.buyer], [a.gp, a.lpac]);
    // Revealed to the GP only — the lpac gets the certificate, not the bid tape.
    case 'Continuum.Auction:RevealedBid':
      return proj([a.buyer], [a.gp]);
    case 'Continuum.Auction:BookSealProposal':
      return proj([a.gp], [a.lpac]);
    case 'Continuum.Auction:SealedBook':
    case 'Continuum.Auction:BookAttestation':
    case 'Continuum.Auction:AllocationTicket':
      return proj([a.gp, a.lpac]);
    // A finalist sees only its OWN invite — the roster never leaks to peers.
    case 'Continuum.Auction:RevealInvite':
      return proj([a.gp, a.lpac], [a.buyer]);
    case 'Continuum.Auction:AuctionCertificate':
      return proj([a.gp, a.lpac]);
    // A buyer sees only its own fill; the lpac sees all of them.
    case 'Continuum.Auction:BuyerAllocation':
      return proj([a.gp], [a.buyer, a.lpac]);
    // Election — likewise blind; only the contentless marker reaches the GP.
    case 'Continuum.Election:LPElection':
      return proj([a.lp]);
    case 'Continuum.Election:ElectionFiled':
      return proj([a.lp], [a.gp]);
    // Consent
    case 'Continuum.Consent:LPACConsentRequest':
      return proj([a.gp], [a.lpac]);
    case 'Continuum.Consent:LPACConsent':
      return proj([a.lpac], [a.gp]);
    // Valuation
    case 'Continuum.Valuation:ValuationReport':
      return proj([a.agent], [a.gp]);
    case 'Continuum.Valuation:FairnessOpinion':
      return proj([a.provider], [a.gp, a.lpac]);
    // Issuance
    case 'Continuum.Issuance:IssuanceBasis':
      return proj([a.gp]);
    case 'Continuum.Issuance:PurchaseAgreement':
      return proj([a.oldFund, a.vehicle]);
    // Registry
    case 'Continuum.Registry:RegistryHolding':
      return proj([a.admin], [a.owner]);
    case 'Continuum.Registry:RegistryAllocationFactory':
      return proj([a.admin]);
    case 'Continuum.Registry:RegistryAllocation':
      return proj(
        [a.admin],
        [a.spec?.transferLeg?.sender, a.spec?.transferLeg?.receiver, a.spec?.settlement?.executor],
      );
    case 'Continuum.Registry:ExecDelegationProposal':
      return proj([a.admin], [a.party]);
    case 'Continuum.Registry:ExecDelegation':
      return proj([a.admin, a.party]);
    // Participation
    case 'Continuum.Participation:OldFundInterestOffer':
      return proj([a.oldFund], [a.lp]);
    case 'Continuum.Participation:OldFundInterest':
      return proj([a.oldFund, a.lp]);
    case 'Continuum.Participation:DealParticipation':
      return proj([a.lp], [a.gp]);
    case 'Continuum.Participation:AcceptedParticipation':
      return proj([a.gp, a.lp]);
    // Settlement / credential / document
    case 'Continuum.Settlement:TransferLegRequest':
      return proj([a.gp], [a.sender, a.receiver]);
    case 'Continuum.Credential:EligibilityCredential':
      return proj([a.issuer], [a.holder]);
    case 'Continuum.Document:SignedDocument':
      return proj([a.attestor]);
    default:
      return proj([submitter]);
  }
}

/**
 * Template `ensure` clauses, verbatim from the Daml. Enforced on EVERY create — bare
 * CreateCommands and choice-body creates alike — because both fail on a real ledger.
 * Money comparisons run on scaled BigInts so the invariants are exact, as on-ledger.
 * Templates without an `ensure` in the Daml deliberately have no case here.
 */
function ensureOf(templateId: string, a: Record<string, any>): void {
  const ok = (cond: unknown): void =>
    assert(cond, `${entityOf(templateId)}: template precondition violated (ensure)`);
  const d = toScaled;
  switch (entityOf(templateId)) {
    case 'Continuum.Auction:Solicitation': {
      const fs = (a.finalists ?? []) as string[];
      return ok(!fs.includes(a.gp) && new Set(fs).size === fs.length && num(a.minBids) >= 1);
    }
    // the GP self-dealing guard (matrix 8.11): the GP cannot bid on its own deal
    case 'Continuum.Auction:SealedBid':
    case 'Continuum.Auction:RevealedBid':
      return ok(d(a.pctOfNav) > 0n && d(a.pctOfNav) <= SCALE && d(a.capacity) > 0n && a.buyer !== a.gp);
    case 'Continuum.Auction:AuctionCertificate':
      return ok(
        d(a.clearingPct) > 0n &&
          d(a.clearingPct) <= SCALE &&
          num(a.bidCount) >= 1 &&
          d(a.bidLow) <= d(a.clearingPct) &&
          d(a.clearingPct) <= d(a.bidHigh) && // the price is a book price
          a.leadBuyer !== a.gp &&
          (a.leadWasHighest === true || (a.justification ?? '') !== ''),
      );
    // MFN as an invariant: no fill can be written down at any other price
    case 'Continuum.Auction:BuyerAllocation':
      return ok(d(a.navFilled) >= 0n && d(a.units) === roundScaled(mulScaled(d(a.clearingPct), d(a.navFilled))));
    case 'Continuum.Election:LPElection':
      return ok(d(a.rollNav) >= 0n && d(a.sellNav) >= 0n && d(a.rollNav) + d(a.sellNav) === d(a.positionNav));
    case 'Continuum.Issuance:PurchaseAgreement':
      return ok(d(a.price) === roundScaled(mulScaled(d(a.clearingPct), d(a.refNav))));
    case 'Continuum.Registry:RegistryHolding':
      return ok(d(a.amount) > 0n);
    case 'Continuum.Valuation:ValuationReport':
      return ok(d(a.navLow) <= d(a.navHigh) && a.agent !== a.gp);
    case 'Continuum.Valuation:FairnessOpinion':
      return ok(d(a.fairLow) <= d(a.fairHigh) && a.provider !== a.gp);
    default:
      return;
  }
}

/** The choices the UI exercises that do NOT archive their target. (Reveal IS consuming.) */
const NONCONSUMING = new Set(['ExecFor', 'BurnFor', 'FetchDoc', 'ProbeBurn', 'FileBid']);

export class FakeLedger {
  private contracts: Contract[] = [];
  private updates: Update[] = [];
  private seq = 0;

  offset(): number {
    return this.updates.length;
  }

  /**
   * Submit as `party` — the spine has already pinned this to the session tenant, so the
   * acting party is trustworthy here exactly as a signature would make it on-ledger.
   * A throw anywhere in the batch rolls the whole submit back: atomicity, as promised.
   */
  submit(party: string, commands: JsCommand[]): string {
    const snapshot = this.contracts.map((c) => ({ ...c }));
    const updateId = `sbx-update-${this.updates.length + 1}`;
    const events: EventNode[] = [];
    try {
      for (const cmd of commands) {
        if ('CreateCommand' in cmd) {
          const { templateId, createArguments } = cmd.CreateCommand;
          const contract = this.create(templateId, createArguments as Record<string, any>, party);
          // AUTHORITY: a submitted create must carry every signatory's authority. In
          // Daml a lone party cannot conjure a two-signatory contract; without this
          // check the sandbox would happily let the GP mint an AuctionCertificate
          // (signatory gp+lpac) by hand — which is exactly the defect the auction
          // rework exists to close, so the demo environment must refuse it too.
          // Creates made INSIDE a choice body go through this.create directly and keep
          // their delegated authority, as they do on a real ledger.
          const unauthorized = contract.signatories.filter((s) => s !== party);
          if (unauthorized.length) {
            throw new Error(
              `missing authorization from ${unauthorized.join(', ')} to create ${entityOf(templateId)}`,
            );
          }
          events.push({ kind: 'created', contract });
        } else {
          const { contractId, choice, choiceArgument } = cmd.ExerciseCommand;
          this.exercise(party, contractId, choice, (choiceArgument ?? {}) as Record<string, any>, updateId, events);
        }
      }
    } catch (e) {
      this.contracts = snapshot; // nested failure aborts the whole transaction
      throw e;
    }
    this.updates.push({ updateId, offset: this.updates.length + 1, recordTime: new Date().toISOString(), events });
    return updateId;
  }

  /** Typed ACS read (the valuation seed's idempotency port). */
  activeContracts(party: string, templateSuffix?: string): ActiveContract[] {
    return this.visible(party, templateSuffix).map((c) => ({
      contractId: c.contractId,
      templateId: c.templateId,
      args: c.args,
    }));
  }

  /** ACS in the JSON Ledger API v2 envelope HttpLedgerClient unwraps. */
  activeContractsRaw(party: string): unknown[] {
    return this.visible(party).map((c) => ({
      contractEntry: {
        JsActiveContract: {
          createdEvent: {
            contractId: c.contractId,
            templateId: c.templateId,
            createArgument: c.args,
            createdEventBlob: '',
            signatories: c.signatories,
            observers: c.observers,
          },
          synchronizerId: 'sandbox::synchronizer',
        },
      },
    }));
  }

  /** The Ledger Inspector's proof: one committed transaction, projected to `party`. */
  updateById(updateId: string, party: string): unknown | null {
    const u = this.updates.find((x) => x.updateId === updateId);
    if (!u) return null;
    const events = u.events
      .filter((e) =>
        e.kind === 'created'
          ? [...e.contract.signatories, ...e.contract.observers].includes(party)
          : e.witnesses.includes(party),
      )
      .map((e, i) =>
        e.kind === 'created'
          ? {
              CreatedTreeEvent: {
                value: {
                  offset: u.offset,
                  nodeId: i,
                  contractId: e.contract.contractId,
                  templateId: e.contract.templateId,
                  createArgument: e.contract.args,
                  signatories: e.contract.signatories,
                  observers: e.contract.observers,
                  witnessParties: [...e.contract.signatories, ...e.contract.observers],
                },
              },
            }
          : {
              ExercisedTreeEvent: {
                value: {
                  offset: u.offset,
                  nodeId: i,
                  contractId: e.contractId,
                  templateId: e.templateId,
                  choice: e.choice,
                  actingParties: [e.actingParty],
                  consuming: e.consuming,
                  witnessParties: e.witnesses,
                },
              },
            },
      );
    return {
      update: {
        Transaction: {
          value: {
            updateId: u.updateId,
            commandId: `sbx-cmd-${u.offset}`,
            workflowId: '',
            effectiveAt: u.recordTime,
            recordTime: u.recordTime,
            offset: u.offset,
            synchronizerId: 'sandbox::synchronizer',
            events,
          },
        },
      },
    };
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private visible(party: string, templateSuffix?: string): Contract[] {
    return this.contracts.filter(
      (c) =>
        !c.archivedBy &&
        (c.signatories.includes(party) || c.observers.includes(party)) &&
        (!templateSuffix || c.templateId.endsWith(templateSuffix)),
    );
  }

  private active(contractId: string): Contract {
    const c = this.contracts.find((x) => x.contractId === contractId);
    if (!c) fail(`contract ${contractId} not found`);
    if (c!.archivedBy) fail(`contract ${contractId} is already archived`);
    return c!;
  }

  private create(templateId: string, args: Record<string, any>, submitter: string): Contract {
    ensureOf(templateId, args); // template precondition — rejected before the contract exists
    const contract: Contract = {
      contractId: `sbx-${shortOf(templateId).toLowerCase()}-${++this.seq}`,
      templateId,
      args,
      ...projectionOf(templateId, args, submitter),
    };
    this.contracts.push(contract);
    return contract;
  }

  private exercise(
    party: string,
    contractId: string,
    choice: string,
    arg: Record<string, any>,
    updateId: string,
    events: EventNode[],
  ): void {
    const target = this.active(contractId);
    events.push({
      kind: 'exercised',
      contractId,
      templateId: target.templateId,
      choice,
      actingParty: party,
      consuming: !NONCONSUMING.has(choice),
      witnesses: [...target.signatories, ...target.observers],
    });

    const a = target.args;
    const create = (templateId: string, args: Record<string, any>, submitter = party): Contract => {
      const c = this.create(templateId, args, submitter);
      events.push({ kind: 'created', contract: c });
      return c;
    };
    const archive = (c: Contract) => {
      c.archivedBy = updateId;
    };
    /** Controller check — exercising a choice you don't control fails, as on-ledger. */
    const controller = (who: string) =>
      assert(party === who, `${choice}: controller is ${who.split('::')[0]}, not ${party.split('::')[0]}`);
    /** Consuming recreate: `create this with …` — new contract id, same stakeholders. */
    const recreate = (patch: Record<string, any>) => {
      archive(target);
      return create(target.templateId, { ...a, ...patch }, target.signatories[0]);
    };

    switch (`${entityOf(target.templateId)}.${choice}`) {
      // ── ContinuationDeal — the stage machine ────────────────────────────────
      case 'Continuum.Deal:ContinuationDeal.Break': {
        controller(a.gp);
        assert(a.stage !== 'Closed' && a.stage !== 'Broken', 'already terminal');
        recreate({ stage: 'Broken' });
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.RecordConsent': {
        controller(a.lpac); // the LPAC consents — not the GP
        // gated on LeadSelected: the LPAC waives conflicts against a KNOWN lead + price
        assert(a.stage === 'LeadSelected', 'consent follows lead selection');
        recreate({ stage: 'Consented' });
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.SetClearing': {
        fail('SetClearing retired — the price is derived by SelectLead');
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.OpenBidding': {
        controller(a.gp);
        assert(a.stage === 'Setup', 'bidding opens from Setup');
        // gp∉finalists / no duplicates / minBids>=1 fire in ensureOf on this create,
        // exactly where the Daml's Solicitation `ensure` fires
        create(T.solicitation, {
          gp: a.gp,
          lpac: a.lpac,
          // the join key, NOT the display name — bids and antecedents bind on this
          dealId: a.dealId,
          bidDeadline: arg.bidDeadline,
          revealDeadline: arg.revealDeadline,
          finalists: arg.finalists ?? [],
          minBids: arg.minBids,
        });
        recreate({ stage: 'Bidding' });
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.ApplyAuctionResult': {
        controller(a.gp);
        assert(a.stage === 'Bidding', 'the auction result applies from Bidding');
        const cert = this.active(arg.certCid);
        assert(cert.args.dealId === a.dealId && cert.args.gp === a.gp, 'certificate is for a different deal');
        // the price is READ off the certificate — no party ever types it
        recreate({ clearingPrice: cert.args.clearingPct, stage: 'LeadSelected' });
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.OpenElections': {
        controller(a.gp);
        assert(a.stage === 'Consented', 'elections need LPAC consent first');
        assert(a.clearingPrice != null, 'elections need the clearing price published');
        recreate({ stage: 'Electing' });
        return;
      }
      case 'Continuum.Deal:ContinuationDeal.Close': {
        controller(a.gp);
        assert(a.stage === 'Consented' || a.stage === 'Electing', 'must be consented/electing');

        const basis = this.active(arg.basisCid);
        assert(basis.args.gp === a.gp, 'issuance basis is for a different gp');

        // (1) the antecedent DAG — valuation + fairness + auction cert + LPAC consent + PSA.
        //     ValidateIssuance is CONSUMING: the basis is spent by the close.
        this.validateIssuance(basis, party, updateId, events);

        // (2) read the legs BEFORE executing them, and enforce conservation on-ledger:
        //     units issued must equal the PSA price, or nothing happens at all.
        const legExecs: Array<{ _1: string; _2: string }> = arg.legExecs ?? [];
        const legs = legExecs.map(({ _2 }) => {
          const allocation = this.active(_2);
          return {
            instId: String(allocation.args.spec?.transferLeg?.instrumentId?.id ?? ''),
            amount: toScaled(allocation.args.reserved),
          };
        });
        const unitTotal = legs.filter((l) => isUnit(l.instId)).reduce((s, l) => s + l.amount, 0n);
        assert(unitTotal === toScaled(basis.args.psaPrice), 'units issued must equal the PSA price');

        // (3) execute every pre-signed leg, (4) burn each co-signed old-fund interest.
        for (const { _1: delegCid, _2: allocCid } of legExecs) {
          this.exercise(party, delegCid, 'ExecFor', { allocCid }, updateId, events);
        }
        for (const { _1: accPartCid, _2: interestCid } of (arg.burns ?? []) as Array<{ _1: string; _2: string }>) {
          this.exercise(party, accPartCid, 'BurnFor', { interestCid }, updateId, events);
        }

        // (5) the disclosures: aggregates to the LPAC/regulator, a receipt to the room.
        create(T.disclosure, {
          gp: a.gp,
          lpac: a.lpac,
          regulator: a.regulator,
          dealId: a.cv,
          clearingPct: basis.args.clearingPct,
          totalUnits: fromScaled(unitTotal),
          fairnessHash: arg.fairnessHash,
        });
        create(T.receipt, {
          gp: a.gp,
          room: a.room ?? [],
          dealId: a.cv,
          clearingPct: basis.args.clearingPct,
          totalUnits: fromScaled(unitTotal),
        });
        recreate({ stage: 'Closed' });
        return;
      }

      // ── Registry ────────────────────────────────────────────────────────────
      case 'Continuum.Registry:RegistryAllocationFactory.AllocationFactory_Allocate': {
        controller(a.admin);
        assert(arg.expectedAdmin === a.admin, 'wrong admin');
        const spec = arg.allocation;
        const leg = spec.transferLeg;
        const inputs = ((arg.inputHoldingCids ?? []) as string[]).map((cid) => this.active(cid));
        for (const h of inputs) {
          assert(h.args.owner === leg.sender, 'wrong owner');
          assert(h.args.instId === leg.instrumentId.id, 'wrong instrument');
          assert(!h.args.locked, 'holding locked');
          archive(h);
        }
        const total = inputs.reduce((s, h) => s + toScaled(h.args.amount), 0n);
        const legAmount = toScaled(leg.amount);
        assert(total >= legAmount, 'insufficient holdings for allocation');
        create(T.alloc, { admin: a.admin, spec, reserved: leg.amount });
        if (total > legAmount) {
          create(T.holding, {
            admin: a.admin,
            owner: leg.sender,
            instId: leg.instrumentId.id,
            amount: fromScaled(total - legAmount),
            locked: false,
            meta_: {},
          });
        }
        return;
      }
      case 'Continuum.Registry:ExecDelegationProposal.EDP_Accept': {
        controller(a.party); // the delegating party signs its own delegation
        archive(target);
        create(T.execDeleg, { admin: a.admin, party: a.party });
        return;
      }
      case 'Continuum.Registry:ExecDelegation.ExecFor': {
        controller(a.admin);
        const allocation = this.active(arg.allocCid);
        const leg = allocation.args.spec.transferLeg;
        // The delegation carries the co-signature the leg's {sender, receiver, executor}
        // controller set needs — this is the whole point of the propose-accept dance.
        assert(
          [leg.sender, leg.receiver, allocation.args.spec.settlement.executor].includes(a.party) ||
            a.party === a.admin,
          'delegation does not cover this leg',
        );
        events.push({
          kind: 'exercised',
          contractId: allocation.contractId,
          templateId: allocation.templateId,
          choice: 'Allocation_ExecuteTransfer',
          actingParty: party,
          consuming: true,
          witnesses: [...allocation.signatories, ...allocation.observers],
        });
        archive(allocation);
        create(T.holding, {
          admin: allocation.args.admin,
          owner: leg.receiver,
          instId: leg.instrumentId.id,
          amount: allocation.args.reserved,
          locked: false,
          meta_: leg.meta?.values ?? {},
        });
        return;
      }

      // ── Participation ───────────────────────────────────────────────────────
      case 'Continuum.Participation:OldFundInterestOffer.OFI_Accept': {
        controller(a.lp);
        archive(target);
        create(T.interest, { oldFund: a.oldFund, lp: a.lp, nav: a.nav });
        return;
      }
      case 'Continuum.Participation:DealParticipation.Accept': {
        controller(a.gp); // the LP proposed; the GP accepts
        archive(target);
        create(T.accPart, { gp: a.gp, lp: a.lp });
        return;
      }
      case 'Continuum.Participation:AcceptedParticipation.BurnFor': {
        controller(a.gp);
        const interest = this.active(arg.interestCid);
        assert(interest.args.lp === a.lp, 'wrong lp');
        events.push({
          kind: 'exercised',
          contractId: interest.contractId,
          templateId: interest.templateId,
          choice: 'Archive',
          actingParty: party,
          consuming: true,
          witnesses: [...interest.signatories, ...interest.observers],
        });
        archive(interest);
        return;
      }

      // ── Consent / Auction / Election ────────────────────────────────────────
      case 'Continuum.Consent:LPACConsentRequest.Grant': {
        controller(a.lpac);
        const markers = ((arg.bidMarkerCids ?? []) as string[]).map((cid) => this.active(cid));
        const bidders = [...new Set(markers.map((m) => m.args.buyer))];
        const conflicted = (a.memberRoster ?? []).filter((m: string) => bidders.includes(m));
        assert(
          conflicted.every((m: string) => (a.recusals ?? []).includes(m)),
          'recusals must cover every bidding LPAC member',
        );
        archive(target);
        create(T.consent, { gp: a.gp, lpac: a.lpac, dealId: a.dealId, recusals: a.recusals ?? [], granted: true });
        return;
      }
      case 'Continuum.Auction:Solicitation.FileBid': {
        controller(arg.buyer); // the finalist files; the solicitation stays open (nonconsuming)
        assert(Date.now() < Date.parse(a.bidDeadline), 'bid window is closed');
        assert(((a.finalists ?? []) as string[]).includes(arg.buyer), 'not an invited finalist');
        create(T.bidFiled, {
          gp: a.gp,
          lpac: a.lpac,
          buyer: arg.buyer,
          dealId: a.dealId,
          commitHash: arg.commitHash,
          filedAt: new Date().toISOString(),
        });
        return;
      }
      case 'Continuum.Auction:Solicitation.CloseBidding': {
        controller(a.gp);
        // the deadline assert stops the GP slamming the window shut early
        assert(Date.now() >= Date.parse(a.bidDeadline), 'cannot close bidding before the deadline');
        const markers = ((arg.markerCids ?? []) as string[]).map((cid) => this.active(cid));
        assert(
          markers.every((m) => m.args.dealId === a.dealId && m.args.gp === a.gp),
          'marker belongs to a different deal',
        );
        const bidders = markers.map((m) => m.args.buyer);
        assert(new Set(bidders).size === bidders.length, 'duplicate bidder in the book');
        assert(markers.length >= num(a.minBids), 'book is thinner than the committed minimum');
        archive(target);
        create(T.bookSeal, {
          gp: a.gp,
          lpac: a.lpac,
          dealId: a.dealId,
          sealedRoster: markers.map((m) => ({ _1: m.args.buyer, _2: m.args.commitHash })),
        });
        return;
      }
      case 'Continuum.Auction:BookSealProposal.AttestSeal': {
        controller(a.lpac); // the lpac attests "this roster is the whole book"
        archive(target);
        create(T.sealedBook, { gp: a.gp, lpac: a.lpac, dealId: a.dealId, sealedRoster: a.sealedRoster });
        // durable roster copy — SealedBook is consumed by SelectLead, the recusal gate is not
        create(T.bookAttest, { gp: a.gp, lpac: a.lpac, dealId: a.dealId, sealedRoster: a.sealedRoster });
        for (const { _1: buyer, _2: commitHash } of (a.sealedRoster ?? []) as Array<{ _1: string; _2: string }>) {
          create(T.revealInvite, { gp: a.gp, lpac: a.lpac, dealId: a.dealId, buyer, commitHash });
        }
        return;
      }
      case 'Continuum.Auction:BookSealProposal.RejectSeal': {
        controller(a.lpac);
        assert((arg.reason ?? '') !== '', 'a rejection must carry a reason');
        archive(target);
        return;
      }
      case 'Continuum.Auction:SealedBid.Withdraw': {
        controller(a.buyer);
        archive(target);
        return;
      }
      case 'Continuum.Auction:SealedBid.Reveal': {
        controller(a.buyer); // consuming: the sealed bid becomes a revealed bid
        const inv = this.active(arg.inviteCid);
        assert(
          inv.args.buyer === a.buyer && inv.args.dealId === a.dealId && inv.args.gp === a.gp,
          'invite is for a different bidder or deal',
        );
        assert(
          inv.args.commitHash === commitOf(a.dealId, a.buyer, a.pctOfNav, a.capacity, a.salt),
          'revealed bid does not match the sealed commitment',
        );
        // ConsumeInvite — the buyer-controlled choice that spends the invite
        events.push({
          kind: 'exercised',
          contractId: inv.contractId,
          templateId: inv.templateId,
          choice: 'ConsumeInvite',
          actingParty: party,
          consuming: true,
          witnesses: [...inv.signatories, ...inv.observers],
        });
        archive(inv);
        archive(target);
        create(T.revealedBid, {
          gp: a.gp,
          buyer: a.buyer,
          dealId: a.dealId,
          pctOfNav: a.pctOfNav,
          capacity: a.capacity,
          revealedAt: new Date().toISOString(),
        });
        return;
      }
      case 'Continuum.Auction:SealedBook.SelectLead': {
        controller(a.gp);
        const revealedCids = (arg.revealedCids ?? []) as string[];
        const bids = revealedCids.map((cid) => this.active(cid));
        assert(
          bids.every((b) => b.args.dealId === a.dealId && b.args.gp === a.gp),
          'a revealed bid belongs to a different deal',
        );
        const roster = ((a.sealedRoster ?? []) as Array<{ _1: string }>).map((r) => r._1);
        // the supplied book IS the attested book: everyone who sealed revealed
        assert(
          JSON.stringify(bids.map((b) => b.args.buyer as string).sort()) === JSON.stringify([...roster].sort()),
          'revealed book does not match the attested sealed roster',
        );
        assert(revealedCids.includes(arg.leadCid), 'the nominated lead is not in the revealed book');
        const lead = this.active(arg.leadCid);
        assert(lead.args.buyer !== a.gp, 'the GP cannot be the lead bidder');
        const prices = bids.map((b) => toScaled(b.args.pctOfNav));
        const topBid = prices.reduce((m, p) => (p > m ? p : m));
        const isMax = toScaled(lead.args.pctOfNav) === topBid;
        assert(isMax || (arg.justification ?? '') !== '', 'selecting a lead below the best bid requires a justification');
        archive(target);
        // one-shot allocation right, separate so the certificate's cid stays stable
        create(T.ticket, { gp: a.gp, lpac: a.lpac, dealId: a.dealId });
        create(T.cert, {
          gp: a.gp,
          lpac: a.lpac,
          dealId: a.dealId,
          clearingPct: lead.args.pctOfNav, // READ off the bid, never typed
          leadBuyer: lead.args.buyer,
          bidCount: String(bids.length), // Int64 rides the JSON API as a string
          bidLow: fromScaled(prices.reduce((m, p) => (p < m ? p : m))),
          bidHigh: fromScaled(topBid),
          leadWasHighest: isMax,
          justification: arg.justification ?? null,
          bidTabulationHash: tabulationHash(
            a.dealId,
            bids.map((b) => ({ buyer: b.args.buyer, pctOfNav: b.args.pctOfNav, capacity: b.args.capacity })),
          ),
          selectedAt: new Date().toISOString(),
        });
        return;
      }
      case 'Continuum.Auction:AllocationTicket.Allocate': {
        controller(a.gp);
        const cert = this.active(arg.certCid).args;
        assert(cert.dealId === a.dealId && cert.gp === a.gp, 'certificate is for a different deal');
        const bids = ((arg.revealedCids ?? []) as string[]).map((cid) => this.active(cid).args);
        // the tabulation digest is a commitment: this book must be the certified book
        assert(
          tabulationHash(a.dealId, bids.map((b) => ({ buyer: b.buyer, pctOfNav: b.pctOfNav, capacity: b.capacity }))) ===
            cert.bidTabulationHash,
          'supplied book does not match the certified tabulation',
        );
        const included = (arg.included ?? []) as string[];
        assert(included.includes(cert.leadBuyer), 'the lead cannot be excluded from the allocation');
        assert(
          included.length === bids.length || (arg.exclusionNote ?? '') !== '',
          'excluding a syndicate member requires a recorded reason',
        );
        const commits = bids
          .filter((b) => included.includes(b.buyer))
          .map((b) => ({ party: b.buyer as string, capacity: toScaled(b.capacity), isLead: b.buyer === cert.leadBuyer }));
        const sellNav = toScaled(arg.sellNav);
        assert(commits.reduce((s, c) => s + c.capacity, 0n) >= sellNav, 'included demand must cover the sell pool');
        const fills = allocateBuyersExact(toScaled(cert.clearingPct), sellNav, commits);
        // exact equality, as in the Daml — the whole pipeline is scaled-integer math
        assert(fills.reduce((s, f) => s + f.navFilled, 0n) === sellNav, 'allocation must conserve the sell pool');
        archive(target);
        for (const f of fills) {
          create(T.buyerAlloc, {
            gp: a.gp,
            lpac: a.lpac,
            buyer: f.party,
            dealId: a.dealId,
            clearingPct: cert.clearingPct,
            navFilled: fromScaled(f.navFilled),
            units: fromScaled(f.units),
          });
        }
        return;
      }
      case 'Continuum.Election:LPElection.Amend': {
        controller(a.lp);
        assert(
          toScaled(arg.newRoll) >= 0n &&
            toScaled(arg.newSell) >= 0n &&
            toScaled(arg.newRoll) + toScaled(arg.newSell) === toScaled(a.positionNav),
          'roll + sell must equal the position',
        );
        recreate({ rollNav: arg.newRoll, sellNav: arg.newSell });
        return;
      }
      case 'Continuum.Credential:EligibilityCredential.Revoke': {
        controller(a.issuer);
        recreate({ valid: false });
        return;
      }

      default:
        fail(`sandbox ledger: choice ${choice} on ${entityOf(target.templateId)} is not implemented`);
    }
  }

  /** The antecedent-DAG gate. Consuming: a close spends the basis. */
  private validateIssuance(basis: Contract, party: string, updateId: string, events: EventNode[]): void {
    const b = basis.args;
    events.push({
      kind: 'exercised',
      contractId: basis.contractId,
      templateId: basis.templateId,
      choice: 'ValidateIssuance',
      actingParty: party,
      consuming: true,
      witnesses: [...basis.signatories, ...basis.observers],
    });

    // money decisions run on scaled Decimals — exact, as on-ledger
    const clearing = toScaled(b.clearingPct);
    const reconciled = toScaled(b.reconciledNav);
    assert(toScaled(b.psaPrice) === roundScaled(mulScaled(clearing, reconciled)), 'psaPrice != clearing × reconciledNav');

    const valuations = (b.valuationCids ?? []) as string[];
    assert(valuations.length > 0, 'no valuation');
    for (const cid of valuations) {
      const v = this.active(cid).args;
      assert(v.dealId === b.dealId && v.gp === b.gp, 'valuation not for this deal');
      assert(toScaled(v.navLow) <= reconciled && reconciled <= toScaled(v.navHigh), 'reconciledNav outside a valuation range');
      const age = subDate(b.closeDate, v.asOfDate);
      assert(age >= 0 && age <= num(b.maxAsOfDays), 'valuation stale or future-dated');
    }

    const f = this.active(b.fairnessCid).args;
    assert(f.dealId === b.dealId && f.gp === b.gp, 'fairness not for this deal');
    assert(toScaled(f.fairLow) <= clearing && clearing <= toScaled(f.fairHigh), 'clearing outside fairness range');
    const fAge = subDate(b.closeDate, f.opinionDate);
    assert(fAge >= 0 && fAge <= num(b.maxAsOfDays), 'fairness stale or future-dated');

    const cert = this.active(b.auctionCertCid).args;
    assert(cert.dealId === b.dealId && cert.gp === b.gp, 'auction cert not for this deal');
    assert(toScaled(cert.clearingPct) === clearing, 'auction cert clearing mismatch');

    const consent = this.active(b.lpacConsentCid).args;
    assert(consent.dealId === b.dealId && consent.gp === b.gp, 'LPAC consent not for this deal');
    assert(consent.granted, 'LPAC not granted');

    const psa = this.active(b.psaCid).args;
    assert(psa.dealId === b.dealId && psa.oldFund === b.gp && psa.vehicle === b.gp, 'PSA not for this deal');
    assert(toScaled(psa.price) === toScaled(b.psaPrice) && toScaled(psa.clearingPct) === clearing, 'PSA price mismatch');

    basis.archivedBy = updateId;
  }
}

export { entityOf, isUnit, roundDollar, commitOf, tabulationHash, toScaled, fromScaled, mulScaled, divScaled, allocateBuyersExact };
export type { Contract };
