// Advisor / Organizer (role `gp`) — runs the deal. Every write is signed by the
// GP's custodian (POST /action — the backend signs with the GP party's key). Sections:
//
//  1. Closing room  — create the ContinuationDeal (at Setup) and open it to every seat.
//
//  2. Auction       — the sealed-bid process that DERIVES the price: OpenBidding
//     (deadline + minBids fixed before any bid exists), CloseBidding after the
//     deadline, then — once the LPAC attests the book and every finalist reveals —
//     SelectLead reads the clearing price OFF the winning bid and ApplyAuctionResult
//     carries it onto the deal. There is deliberately NO price input on this screen:
//     SetClearing is gone from the ledger, and the GP can no longer type a number.
//
//  3. Settlement    — the GP-signable backstage that feeds the atomic Close,
//     ported step-for-step from app/scripts/close-wallets.ts: create the registry
//     factory, purchase agreement (priced off the CERTIFICATE), mint + allocate the
//     legs, assemble the IssuanceBasis, propose the exec-delegations, offer the
//     old-fund interest — then fire Close, reading every required contract id
//     from the GP's own ACS. (The auction certificate is no longer creatable by a
//     bare command — it is signatory gp+lpac and only SelectLead can mint it.)
//
// The counterparty ACCEPT steps (buyer/LP EDP_Accept, LP OFI_Accept, LP
// DealParticipation) are signed in those roles' OWN tabs — a single browser tab
// can only sign as one party. So a one-tab Close will surface exactly which
// cross-party contracts are still missing; the coordinated live 5-party close is
// Task 9. Nothing here is faked: each button is a real, party-signed command.
import { useEffect, useState } from 'react';
import type { ActiveContract, JsCommand } from '../../../ledger-client/src/types';
import { useLedger, T, R, counter, DEAL_ID, DEMO, shortParty } from '../lib/useLedger';
import { openBidding, closeBidding, selectLead, applyAuctionResult } from '../lib/ops';
import { useInspector } from '../state/Inspector';
import { truncHash } from '../lib/docs';
import IssueUnitsGate, { type GateCheck } from '../components/IssueUnitsGate';
import { HashChip } from '../components/DocVerify';
import { Card, StageHead, fmtM, fmtPct } from './shared';
import { ErrNote, pick, useAction, useRefresh } from './parts';

// `embedded` lets the shared Deal Page mount only the cards for a given tab (and
// hides the standalone StageHead + deal-summary chrome the page already supplies).
// Absent → the full standalone workspace (used by the persona smoke tests).
export type AdvisorSection = 'room' | 'auction' | 'elections' | 'ceremony' | 'settlement' | 'close';

// The bid window the GP commits to at OpenBidding. Long enough for two human seats
// to file plus the backend to seed buyerC's bid; CloseBidding is ledger-gated on the
// deadline having PASSED, and a window that closes with fewer than minBids markers
// bricks the epoch (OpenBidding cannot re-run from Bidding) — reset if that happens.
const REVEAL_WINDOW_MS = 10 * 60_000;
const BID_WINDOW_MS = 120_000;

/** Elections card copy per lifecycle phase — see `electionPhase` below. */
const ELECTIONS = {
  settled: {
    label: 'Elections closed — deal settled',
    hint: <>The deal is settled — the election window is closed and the receipt is anchored on-ledger.</>,
  },
  open: {
    label: 'Elections open',
    hint: <>Elections are open — LPs file privately; you see only that they filed, never the amounts.</>,
  },
  ready: {
    label: 'Open elections',
    hint: (
      <>
        Needs the auction complete (the clearing price is derived from the winning bid) and the deal at{' '}
        <span className="mono">Consented</span> — the LPAC records consent from its Approval queue once the
        lead is selected.
      </>
    ),
  },
  // `OpenElections` asserts `stage == Consented` (Deal.daml:60). The button used to enable on the
  // clearing price alone, so pre-consent it looked live and answered a click with a raw ledger
  // error toast. Same precondition, one source of truth.
  awaitingConsent: {
    label: 'Awaiting LPAC consent',
    hint: (
      <>
        The clearing price is set. Elections open once the LPAC records consent from its Approval queue —
        the deal must reach <span className="mono">Consented</span> first (Deal.daml asserts it).
      </>
    ),
  },
} as const;

export default function Advisor({ embedded }: { embedded?: AdvisorSection[] } = {}) {
  const bare = !!embedded;
  const show = (s: AdvisorSection) => !embedded || embedded.includes(s);
  const L = useLedger();
  const inspector = useInspector();
  const { busy, err, note, run } = useAction();
  const [deal, setDeal] = useState<ActiveContract | null>(null);
  const [have, setHave] = useState<Record<string, boolean>>({});
  // Auction state — all read from the GP's own ACS. The GP sees markers and (post-
  // reveal) RevealedBids; it NEVER sees a SealedBid, and nothing here lets it type a price.
  const [sol, setSol] = useState<ActiveContract | null>(null);
  const [markers, setMarkers] = useState<ActiveContract[]>([]);
  const [bookProp, setBookProp] = useState<ActiveContract | null>(null);
  const [sealedBook, setSealedBook] = useState<ActiveContract | null>(null);
  const [attested, setAttested] = useState<ActiveContract | null>(null);
  const [revealed, setRevealed] = useState<ActiveContract[]>([]);
  const [cert, setCert] = useState<ActiveContract | null>(null);
  const [leadCid, setLeadCid] = useState<string | null>(null);
  const [justification, setJustification] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Allocation leg ids are epoch-scoped: a RegistryAllocation carries no dealId, and its
  // legId ('unit-buyer') is what the ceremony gating + the Close pairing match on. Without the
  // dealId suffix a PRIOR epoch's allocations (which used the old rotated instrument id) satisfy
  // this epoch's "already allocated" checks and get reused by the Close → conservation fails.
  const LEG = { unit: `unit-buyer-${DEAL_ID}`, roll: `unit-roller-${DEAL_ID}`, cash: `cash-lp-${DEAL_ID}` };
  // Ceremony state: the on-chain FACTS behind each gate check + issuance outcome.
  const [receipt, setReceipt] = useState<ActiveContract | null>(null);
  const [closeUpdateId, setCloseUpdateId] = useState<string | null>(null);
  const [facts, setFacts] = useState<{
    valuationHash: string;
    fairnessHash: string;
    clearingPct: number | null;
    consentGranted: boolean;
    unitsToIssue: number;
  }>({ valuationHash: '', fairnessHash: '', clearingPct: null, consentGranted: false, unitsToIssue: Number(DEMO.psaPrice) });

  // Read the GP's own ACS: the deal + presence of each settlement antecedent so
  // the stepper reflects real on-ledger state, not local flags.
  const refresh = async (alive: () => boolean = () => true) => {
    // Scope every read to the CURRENT epoch's deal: the backend rotates the join keys
    // on reset, so an unscoped read surfaces a prior run's contracts.
    //
    // `dealId` is the join key EVERYTHING binds on — the auction family and the whole
    // antecedent DAG alike. Two exceptions, both deliberate: ContinuationDeal itself is
    // found by its display name `cv`, and the post-close FairnessDisclosure /
    // SettlementReceipt carry `cv` rather than `dealId` (Deal.daml:125,128) because
    // they are display artifacts.
    const forDeal = (c: ActiveContract) => c.args.dealId === DEAL_ID;
    const [d, factory, certC0, psa, basis, allocs, valuation, opinion, consent, interestOffer, interest, receiptC, delegProps, delegs, accParts, solC, markerC, bookPropC, sealedBookC, attestC, revealedC] =
      await L.myAcsMany([
        R.deal,
        R.factory,
        R.cert,
        R.psa,
        R.basis,
        R.alloc,
        R.valuation,
        R.opinion,
        R.consent,
        R.interestOffer,
        // The ACCEPTED interest too: OFI_Accept consumes the offer, so the offer alone cannot
        // tell "not yet offered" from "already accepted" (see have.interest* below).
        R.interest,
        R.receipt,
        // These three were never read, so five ceremony rows were hardcoded done={false}: the
        // GP could not tell a signed step from an unsigned one and re-clicking duplicated the
        // contract. A proposal counts as done once EITHER the proposal or the accepted
        // delegation exists (EDP_Accept consumes the proposal).
        R.execDelegProp,
        R.execDeleg,
        R.accPart,
        // The auction family: the GP counts sealed bids it cannot read, then reads the
        // revealed book once the LPAC has attested it.
        R.solicitation,
        R.bidFiled,
        R.bookProposal,
        R.sealedBook,
        R.bookAttestation,
        R.revealedBid,
      ]);
    if (!alive()) return;
    setDeal(pick(d, (c) => c.args.cv === DEMO.cv));
    setSol(pick(solC, forDeal));
    setMarkers(markerC.filter(forDeal));
    setBookProp(pick(bookPropC, forDeal));
    setSealedBook(pick(sealedBookC, forDeal));
    setAttested(pick(attestC, forDeal));
    setRevealed(revealedC.filter(forDeal));
    const legId = (c: ActiveContract) => (c.args.spec as { transferLegId?: string })?.transferLegId;
    const proposedOrAccepted = (party: string) =>
      !!pick(delegProps, (c) => c.args.party === party) || !!pick(delegs, (c) => c.args.party === party);
    const valC = pick(valuation, forDeal);
    const opC = pick(opinion, forDeal);
    // The certificate is minted by SelectLead with dealId = cv (inherited from the book).
    const certC = pick(certC0, forDeal);
    setCert(certC);
    const consC = pick(consent, forDeal);
    const psaC = pick(psa, forDeal);
    const basisC = pick(basis, forDeal);
    setHave({
      factory: !!pick(factory, (c) => c.args.admin === L.me),
      cert: !!certC,
      psa: !!psaC,
      basis: !!basisC,
      allocUnit: !!pick(allocs, (c) => legId(c) === LEG.unit),
      allocRoll: !!pick(allocs, (c) => legId(c) === LEG.roll),
      allocCash: !!pick(allocs, (c) => legId(c) === LEG.cash),
      valuation: !!valC,
      opinion: !!opC,
      // Consent counts only when the LPAC actually GRANTED it (not merely present).
      consent: !!consC && (consC.args.granted as boolean) !== false,
      // Offer-OR-accepted, exactly like the delegation rows above: OFI_Accept CONSUMES the
      // OldFundInterestOffer (Participation.daml), so reading only the offer made these rows
      // re-arm the moment the LP accepted — and a re-click filed a duplicate offer, putting a
      // phantom approval card in that LP's queue mid-ceremony.
      interestExiting:
        !!pick(interestOffer, (c) => c.args.lp === counter.lpExiting) ||
        !!pick(interest, (c) => c.args.lp === counter.lpExiting),
      interestRolling:
        !!pick(interestOffer, (c) => c.args.lp === counter.lpRolling) ||
        !!pick(interest, (c) => c.args.lp === counter.lpRolling),
      // ExecDelegation{Proposal} and AcceptedParticipation carry no dealId (Registry.daml:138-158,
      // Participation.daml:40-45), so party is the only key available — they are standing
      // authority, not per-deal. Good enough to stop the double-sign; see the epoch notes.
      delegBuyer: proposedOrAccepted(counter.buyer),
      delegExiting: proposedOrAccepted(counter.lpExiting),
      delegRolling: proposedOrAccepted(counter.lpRolling),
      accPartExiting: !!pick(accParts, (c) => c.args.lp === counter.lpExiting),
      accPartRolling: !!pick(accParts, (c) => c.args.lp === counter.lpRolling),
    });
    // SettlementReceipt keys on the cv name (Deal.daml creates it with dealId = cv),
    // not the short DEAL_ID — and NO unscoped fallback, or a prior-epoch receipt leaks
    // into this deal's Provenance line.
    setReceipt(pick(receiptC, (c) => c.args.dealId === DEMO.cv));
    setFacts({
      valuationHash: (valC?.args.contentHash as string) || '',
      fairnessHash: (opC?.args.contentHash as string) || '',
      clearingPct: certC ? Number(certC.args.clearingPct) : null,
      consentGranted: !!consC && (consC.args.granted as boolean) !== false,
      unitsToIssue: Number(basisC?.args.psaPrice ?? psaC?.args.price ?? DEMO.psaPrice),
    });
  };
  useRefresh(refresh, [L.me]);

  // 1s ticker while the bid window is open, so the countdown and the Close-bidding
  // gate track the deadline between the 5s ACS polls.
  useEffect(() => {
    if (!sol || bookProp || sealedBook || cert) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sol, bookProp, sealedBook, cert]);

  const stage = (deal?.args.stage as string) ?? null;
  /** A settled deal is terminal — Daml rejects these choices, so the UI must not offer them. */
  const settled = stage === 'Closed' || !!receipt;
  // One phase drives the elections button label, its hint, and whether it is live — the three
  // used to branch separately on the same state, so the hint kept demanding a consent and a
  // price the deal already had (including after the close, with the button still enabled).
  const electionPhase = settled
    ? 'settled'
    : stage === 'Electing'
      ? 'open'
      : stage === 'Consented'
        ? 'ready'
        : 'awaitingConsent';

  // ── deal lifecycle ──────────────────────────────────────────────────────────
  const openRoom = () =>
    run('open', async () => {
      // Create-if-absent: the demo advances epochs on Reset and runs in several tabs, so a
      // deal for THIS epoch may already exist (another GP tab, a stale button, a retry).
      // Creating unconditionally would stack a second ContinuationDeal on the same keys —
      // check the ledger first and adopt the existing one instead of duplicating it.
      const existing = pick(await L.myAcs(R.deal), (c) => c.args.cv === DEMO.cv);
      if (existing) {
        setDeal(existing);
        await refresh();
        return 'Closing room already open — adopted the existing deal.';
      }
      await L.submit(
        [
          {
            CreateCommand: {
              templateId: T.deal,
              createArguments: {
                gp: L.me,
                vehicle: L.me,
                oldFund: L.me,
                lpac: counter.lpac,
                regulator: counter.lpac,
                // Both signable finalists are in the room (buyerB's outcome card needs
                // the deal's derived price). buyerC is backend-held: it observes the
                // Solicitation as a finalist, which is all its headless bid needs.
                room: [counter.buyer, counter.buyerB, counter.lpExiting, counter.lpRolling],
                fund: DEMO.fund,
                cv: DEMO.cv,
                dealId: DEAL_ID,
                asset: DEMO.asset,
                refNav: DEMO.refNav,
                electionDeadline: DEMO.electionDeadline,
                clearingPrice: null,
                gpCommitment: '0.0',
                carryCrystallized: '0.0',
                stage: 'Setup',
              },
            },
          },
        ],
        R.deal,
      );
      await refresh();
      return 'Closing room opened — deal created and signed by the GP custodian.';
    });

  /**
   * The CURRENT deal cid, re-read at the moment of use.
   *
   * Every ContinuationDeal choice is consuming — `create this with …` — so the contract id
   * changes on each one, including the LPAC's `RecordConsent`, which is exercised in ANOTHER
   * session. A GP acting on the id it cached at page load would then submit against an
   * archived contract and fail for reasons that look like nothing to do with what it clicked.
   */
  const currentDealCid = async (): Promise<string> => {
    const d = pick(await L.myAcs(R.deal), (c) => c.args.cv === DEMO.cv);
    if (!d) throw new Error('Open the closing room first.');
    return d.contractId;
  };

  const exerciseDeal = (label: string, choice: string, arg: Record<string, unknown>, ok: string) =>
    run(label, async () => {
      await L.submit(
        [{ ExerciseCommand: { templateId: T.deal, contractId: await currentDealCid(), choice, choiceArgument: arg } }],
        R.deal,
      );
      await refresh();
      return ok;
    });

  const openElections = () =>
    exerciseDeal('elect', 'OpenElections', {}, 'Elections open — LPs can now file their roll/sell decisions.');

  // ── the auction (no price input anywhere below — the ledger has no such choice) ──
  const openBiddingWindow = () =>
    run('openBidding', async () => {
      // The competition commitment (deadline + minBids) is fixed BEFORE any bid exists.
      const bidDeadline = new Date(Date.now() + BID_WINDOW_MS).toISOString();
      await L.submit(
        [
          openBidding(await currentDealCid(), {
            // A finalist that seals a bid and then goes silent would otherwise strand
            // the book; after this the GP can exclude it, but ONLY by handing in its
            // unconsumed invite -- a revealed bid has none, so a live price is safe.
            revealDeadline: new Date(Date.now() + BID_WINDOW_MS + REVEAL_WINDOW_MS).toISOString(),
            bidDeadline,
            finalists: [counter.buyer, counter.buyerB, counter.buyerC],
            minBids: 3,
          }),
        ],
        R.solicitation,
        (c) => c.args.dealId === DEAL_ID,
      );
      await refresh();
      return 'Bidding open — 3 finalists invited, minimum book of 3, deadline committed on-ledger.';
    });

  const closeBiddingWindow = () =>
    run('closeBidding', async () => {
      if (!sol) throw new Error('No open solicitation.');
      await L.submit(
        [closeBidding(sol.contractId, markers.map((m) => m.contractId))],
        R.bookProposal,
        (c) => c.args.dealId === DEAL_ID,
      );
      await refresh();
      return 'Bidding closed — sealed roster proposed to the LPAC for attestation.';
    });

  // Ranked book, highest first. Revealed to the GP only — the fields exist because
  // every buyer exercised Reveal against its own invite.
  const ranked = [...revealed].sort((a, b) => Number(b.args.pctOfNav) - Number(a.args.pctOfNav));
  const rosterSize = ((attested?.args.sealedRoster as unknown[] | undefined) ?? []).length;
  const topCid = ranked[0]?.contractId ?? null;
  // Mirror the ledger rule in the UI so the officer is not bounced by a rejected
  // command: a lead that is not the highest bid REQUIRES a justification (SelectLead
  // asserts it; the certificate's `ensure` re-asserts it).
  const leadNotHighest = leadCid != null && leadCid !== topCid;
  const needJustification = leadNotHighest && justification.trim() === '';

  const selectLeadAndDerive = () =>
    run('selectLead', async () => {
      if (!sealedBook) throw new Error('No attested sealed book.');
      if (!leadCid) throw new Error('Nominate a lead first.');
      if (needJustification) throw new Error('Selecting a lead below the best bid requires a justification.');
      // Two submits: ApplyAuctionResult needs the certificate's contract id, which
      // only exists once SelectLead commits — a single command list cannot forward-
      // reference it. If the second submit fails, the "Apply result" retry below
      // finishes the job off the durable certificate.
      const res = await L.submit(
        [
          selectLead(sealedBook.contractId, {
            revealedCids: ranked.map((r) => r.contractId),
            leadCid,
            justification: leadNotHighest ? justification.trim() : null,
          }),
        ],
        R.cert,
        (c) => c.args.dealId === DEAL_ID,
      );
      const certCid = res.contract?.contractId;
      if (!certCid) throw new Error('Lead selected, but the certificate has not appeared yet — use "Apply result to deal" once it does.');
      await L.submit([applyAuctionResult(await currentDealCid(), certCid)], R.deal);
      await refresh();
      return 'Lead selected — the clearing price was read off the winning bid and applied to the deal.';
    });

  // Recovery path: certificate exists but the deal never advanced (the second submit
  // of selectLeadAndDerive failed, or another tab raced the deal cid).
  const applyResult = () =>
    run('applyResult', async () => {
      if (!cert) throw new Error('No auction certificate.');
      await L.submit([applyAuctionResult(await currentDealCid(), cert.contractId)], R.deal);
      await refresh();
      return 'Auction result applied — the deal now carries the derived clearing price.';
    });

  // ── settlement helpers (all GP-signed) ──────────────────────────────────────
  const create = (templateId: string, createArguments: Record<string, unknown>): JsCommand[] => [
    { CreateCommand: { templateId, createArguments } },
  ];

  const step = (label: string, ok: string, fn: () => Promise<void>) =>
    run(label, async () => {
      await fn();
      await refresh();
      return ok;
    });

  const createFactory = () =>
    step('factory', 'Registry allocation factory created.', async () => {
      await L.submit(create(T.factory, { admin: L.me }), R.factory);
    });

  // (createCert is GONE: the certificate is signatory gp+lpac and only
  // SealedBook.SelectLead can mint it — a bare CreateCommand would just error.)

  /**
   * THIS deal's auction certificate, re-read at the moment of use. The certificate is
   * the ONLY source of the clearing price downstream — reading DEMO.clearingPct here
   * would re-open the exact typed-price leak the auction closed.
   */
  const requireCert = async (): Promise<ActiveContract> => {
    const c = pick(await L.myAcs(R.cert), (x) => x.args.dealId === DEAL_ID);
    if (!c)
      throw new Error(
        'No auction certificate — the clearing price is derived from the winning bid. Run the auction to lead selection first.',
      );
    return c;
  };

  /** PurchaseAgreement `ensure price == roundDollar (clearingPct × refNav)` — derived, never typed. */
  const priceAt = (clearingPct: string): string => `${Math.round(Number(clearingPct) * Number(DEMO.refNav))}.0`;

  const createPsa = () =>
    step('psa', 'Purchase agreement signed at the certificate price.', async () => {
      const c = await requireCert();
      const clearingPct = String(c.args.clearingPct);
      await L.submit(
        create(
          T.psa,
          { oldFund: L.me, vehicle: L.me, dealId: DEAL_ID, price: priceAt(clearingPct), refNav: DEMO.refNav, clearingPct, asOfDate: DEMO.closeDate },
        ),
        R.psa,
      );
    });

  const allocateLeg = async (receiver: string, instId: string, amount: string, legId: string) => {
    const factoryCid = pick(await L.myAcs(R.factory), (c) => c.args.admin === L.me)?.contractId;
    if (!factoryCid) throw new Error('Create the registry allocation factory first.');
    // Match the holding we just minted, not merely the newest one of this template: the GP is
    // the registry `admin`, so its ACS holds every MERIDIAN-CV-I holding ever minted — including
    // other parties' and prior epochs' (the unit id never rotates). An unmatched poll could hand
    // a stale cid to `inputHoldingCids` below.
    const mint = await L.submit(
      create(T.holding, { admin: L.me, owner: L.me, instId, amount, locked: false, meta_: {} }),
      R.holding,
      (c) => c.args.owner === L.me && c.args.instId === instId && Number(c.args.amount) === Number(amount),
    );
    const holdingCid = mint.contract?.contractId;
    if (!holdingCid) throw new Error('Minted holding did not appear in the GP ACS.');
    const NOW = new Date().toISOString();
    const spec = {
      settlement: { executor: L.me, settlementRef: { id: legId, cid: null }, requestedAt: NOW, allocateBefore: NOW, settleBefore: NOW, meta: { values: {} } },
      transferLegId: legId,
      transferLeg: { sender: L.me, receiver, amount, instrumentId: { admin: L.me, id: instId }, meta: { values: {} } },
    };
    await L.submit(
      [
        {
          ExerciseCommand: {
            templateId: T.allocFactoryIface,
            contractId: factoryCid,
            choice: 'AllocationFactory_Allocate',
            choiceArgument: { expectedAdmin: L.me, allocation: spec, requestedAt: NOW, inputHoldingCids: [holdingCid], extraArgs: { context: { values: {} }, meta: { values: {} } } },
          },
        },
      ],
      R.alloc,
    );
  };

  // The three legs. The two UNIT legs sum to the PSA price — Deal.daml's Close asserts it
  // on-ledger, so an incoherent cap table cannot settle: it aborts the whole transaction.
  const allocUnit = () =>
    step('allocUnit', 'Unit leg minted + allocated to the buyer.', () =>
      allocateLeg(counter.buyer, DEMO.unit, DEMO.buyerUnits, LEG.unit),
    );
  const allocRoll = () =>
    step('allocRoll', 'Rolled-unit leg minted + allocated to the rolling LP.', () =>
      allocateLeg(counter.lpRolling, DEMO.unit, DEMO.rollerUnits, LEG.roll),
    );
  const allocCash = () =>
    step('allocCash', 'Cash leg minted + allocated to the exiting LP.', () =>
      allocateLeg(counter.lpExiting, DEMO.usdc, DEMO.cashAmt, LEG.cash),
    );

  const createBasis = () =>
    step('basis', 'Issuance basis assembled from the antecedent DAG.', async () => {
      const cid = async (suffix: string, pred: (c: ActiveContract) => boolean) => {
        const c = pick(await L.myAcs(suffix), pred);
        if (!c) throw new Error(`Missing antecedent (${suffix}). Have the valuer anchor the valuation, LPAC sign fairness + grant consent, and complete the auction + PSA first.`);
        return c.contractId;
      };
      const forDeal = (c: ActiveContract) => c.args.dealId === DEAL_ID;
      // The certificate is the price authority; everything priced below derives from it.
      const certC = await requireCert();
      const clearingPct = String(certC.args.clearingPct);
      const vrCid = await cid(R.valuation, forDeal);
      const foCid = await cid(R.opinion, forDeal);
      const acCid = certC.contractId;
      const lcCid = await cid(R.consent, forDeal);
      const psaCid = await cid(R.psa, forDeal);
      await L.submit(
        create(
          T.basis,
          {
            gp: L.me,
            dealId: DEAL_ID,
            reconciledNav: DEMO.reconciledNav,
            clearingPct,
            psaPrice: priceAt(clearingPct),
            reconciliation: 'InRangeOfAll',
            valuationCids: [vrCid],
            fairnessCid: foCid,
            auctionCertCid: acCid,
            lpacConsentCid: lcCid,
            psaCid,
            closeDate: DEMO.closeDate,
            maxAsOfDays: '120',
          },
        ),
        R.basis,
      );
    });

  const proposeDelegation = (party: string, who: string) =>
    step(`deleg-${who}`, `Execution delegation proposed to the ${who}.`, async () => {
      await L.submit(create(T.execDelegProp, { admin: L.me, party }), R.execDelegProp);
    });

  // Both LPs leave the old fund — the seller for cash, the roller for units — so both
  // hand back an old-fund interest for the close to burn.
  const offerInterest = (lp: string, nav: string, who: string) =>
    step(`interest-${who}`, `Old-fund interest offered to the ${who}.`, async () => {
      await L.submit(create(T.interestOffer, { oldFund: L.me, lp, nav }), R.interestOffer);
    });

  const acceptParticipation = (lp: string, who: string) =>
    step(`accpart-${who}`, `${who} participation accepted.`, async () => {
      const dp = pick(await L.myAcs(R.dealPart), (c) => c.args.lp === lp);
      if (!dp) throw new Error(`No DealParticipation from the ${who} yet — they propose it in their tab.`);
      await L.submit([{ ExerciseCommand: { templateId: T.dealPart, contractId: dp.contractId, choice: 'Accept', choiceArgument: {} } }], R.accPart);
    });

  // ── the atomic Close (GP signs alone, consuming pre-signed authority) ────────
  const close = () =>
    run('close', async () => {
      if (!deal) throw new Error('No deal to close.');
      const need = async (suffix: string, pred: (c: ActiveContract) => boolean, what: string) => {
        const c = pick(await L.myAcs(suffix), pred);
        if (!c) throw new Error(`Close blocked: missing ${what}. This contract is created/accepted in another role's tab — the coordinated live close is Task 9.`);
        return c.contractId;
      };
      const forDeal = (c: ActiveContract) => c.args.dealId === DEAL_ID;
      const legId = (c: ActiveContract) => (c.args.spec as { transferLegId?: string })?.transferLegId;
      const basisCid = await need(R.basis, forDeal, 'IssuanceBasis (assemble it above)');
      const execBuyerCid = await need(R.execDeleg, (c) => c.args.party === counter.buyer, "buyer's accepted ExecDelegation");
      const execExitingCid = await need(R.execDeleg, (c) => c.args.party === counter.lpExiting, "exiting LP's accepted ExecDelegation");
      const execRollingCid = await need(R.execDeleg, (c) => c.args.party === counter.lpRolling, "rolling LP's accepted ExecDelegation");
      const allocUnitCid = await need(R.alloc, (c) => legId(c) === LEG.unit, "allocated unit leg (buyer's)");
      const allocRollCid = await need(R.alloc, (c) => legId(c) === LEG.roll, "allocated rolled-unit leg (rolling LP's)");
      const allocCashCid = await need(R.alloc, (c) => legId(c) === LEG.cash, 'allocated cash leg');
      const accExitingCid = await need(R.accPart, (c) => c.args.lp === counter.lpExiting, "exiting LP's AcceptedParticipation");
      const accRollingCid = await need(R.accPart, (c) => c.args.lp === counter.lpRolling, "rolling LP's AcceptedParticipation");
      const interestExitingCid = await need(R.interest, (c) => c.args.lp === counter.lpExiting, "exiting LP's accepted OldFundInterest");
      const interestRollingCid = await need(R.interest, (c) => c.args.lp === counter.lpRolling, "rolling LP's accepted OldFundInterest");
      // Cash out, units in, rolled units in, both old interests burned — one transaction.
      const closeArg = {
        basisCid,
        legExecs: [
          { _1: execBuyerCid, _2: allocUnitCid },
          { _1: execRollingCid, _2: allocRollCid },
          { _1: execExitingCid, _2: allocCashCid },
        ],
        burns: [
          { _1: accExitingCid, _2: interestExitingCid },
          { _1: accRollingCid, _2: interestRollingCid },
        ],
        fairnessHash: DEMO.fairnessHash,
      };
      // Re-read the cid: the LPAC's consent (another session, consuming) has almost certainly
      // replaced the deal since this page loaded.
      const res = await L.submit(
        [{ ExerciseCommand: { templateId: T.deal, contractId: await currentDealCid(), choice: 'Close', choiceArgument: closeArg } }],
        R.receipt,
      );
      setCloseUpdateId(res.updateId ?? null);
      await refresh();
      return 'Close signed — one atomic transaction moved every leg and produced the settlement receipt.';
    });

  // The LIVE gate checks — each reads this deal's on-chain state; the fact
  // strings carry the anchored proof (sha256 / clearing %) when observed.
  const ceremonyChecks: GateCheck[] = [
    {
      key: 'valuation',
      label: 'Independent valuation anchored',
      ok: !!have.valuation,
      fact: `sha256 ${truncHash(facts.valuationHash)} · Kroll`,
    },
    {
      key: 'fairness',
      label: 'Fairness opinion anchored',
      ok: !!have.opinion,
      fact: `sha256 ${truncHash(facts.fairnessHash)}`,
    },
    {
      key: 'consent',
      label: 'LPAC consent recorded',
      ok: !!have.consent,
      fact: 'LPAC recorded consent',
    },
    {
      key: 'auction',
      label: 'Auction certificate',
      ok: !!have.cert,
      // No DEMO fallback: the certificate is the only price there is.
      fact:
        facts.clearingPct != null
          ? `clearing ${Math.round(facts.clearingPct * 100)}% of NAV — derived from the winning bid`
          : 'pending — no lead selected yet',
    },
    // The four artifact proofs are what the BASIS validates; the Close additionally asserts the
    // deal itself reached Consented/Electing (Deal.daml:77). Without this row the gate could sit
    // fully green with "Issue units" enabled while the ledger rejected the submit — the four
    // documents can all be signed while the four-eyes release is still pending.
    {
      key: 'stage',
      label: 'Deal consented on-ledger',
      ok: stage === 'Consented' || stage === 'Electing' || stage === 'Closed',
      fact: stage ? `deal at ${stage}` : 'no deal open',
    },
  ];

  // One backstage step = one status row: what it is, its on-ledger state, and the
  // signing action. Done → confirmed (green, no button); blocked → the button says
  // nothing until its prerequisites exist; available → sign. Post-close, every step
  // that no longer reads as done was CONSUMED by the Close (allocations executed,
  // basis validated, authority spent) — offering to re-sign it would describe a deal
  // that has already settled.
  const StepRow = ({ id, label, done, onClick, disabled }: { id: string; label: string; done: boolean; onClick: () => void; disabled?: boolean }) => (
    <div className={`task${done || settled ? ' muted' : ''}`}>
      <span className={`tk-dot${done || settled ? ' done' : disabled ? ' blocked' : ''}`} aria-hidden="true" />
      <div className="tk-main">
        <span className="tk-title">{label}</span>
        <span className="tk-where">
          {done
            ? 'Signed — on-ledger'
            : settled
              ? 'Spent inside the atomic Close'
              : disabled
                ? 'Blocked — prerequisites missing'
                : 'Ready to sign'}
        </span>
      </div>
      {done ? (
        <span className="chip ok">Signed</span>
      ) : settled ? (
        <span className="chip ok">Consumed by the close</span>
      ) : (
        <button className="btn sm" type="button" disabled={!!busy || disabled} onClick={onClick}>
          {busy === id ? 'Signing…' : 'Sign'}
        </button>
      )}
    </div>
  );

  return (
    <div className="stack g4">
      {!bare && (
        <StageHead
          tag="ADVISOR"
          role="Organizer"
          title="Run the closing room"
          lede="One source of truth for the close, signed by your custodian on your behalf. Everyone's in the room — nobody can see anyone else's private inputs until the atomic settlement."
        />
      )}

      {!bare && (
        <Card title={deal ? (deal.args.cv as string) : DEMO.cv}>
          <dl className="kv">
            <dt>Signed in as</dt>
            <dd className="mono">{shortParty(L.me)}</dd>
            <dt>Stage</dt>
            <dd>{stage ?? <span className="chip pending">no deal yet</span>}</dd>
            <dt>Clearing price</dt>
            <dd>{deal?.args.clearingPrice ? `${fmtPct(deal.args.clearingPrice)} of NAV — derived` : <span className="chip sealed">pending — derived by the auction</span>}</dd>
            <dt>Reference NAV</dt>
            <dd>{deal ? fmtM(deal.args.refNav) : '—'}</dd>
          </dl>
        </Card>
      )}

      {show('room') && (
        <Card title="Closing room">
          <div className="stack g3">
            <div className="actions">
              <button className="btn primary" type="button" disabled={!!busy || !!deal} onClick={openRoom}>
                {busy === 'open' ? 'Signing…' : deal ? 'Closing room open' : 'Open closing room'}
              </button>
            </div>
            <p className="hint">
              Creates the ContinuationDeal at <span className="mono">Setup</span> and opens it to every seat.
              The price comes later — from the auction, not from you.
            </p>
          </div>
        </Card>
      )}

      {/* The auction. There is NO price input in this card, or anywhere on this seat:
          the ledger retired SetClearing, and the clearing price exists only as a field
          READ off the winning bid inside SelectLead. */}
      {show('auction') && (
        <Card title="Sealed-bid auction — the price is derived, not typed">
          {cert ? (
            <div className="stack g3">
              <span className="chip ok">Auction certificate — signed gp + lpac</span>
              <dl className="kv">
                <dt>Clearing price</dt>
                <dd>{fmtPct(cert.args.clearingPct)} of NAV — read off the winning bid</dd>
                <dt>Lead</dt>
                <dd className="mono">{shortParty(String(cert.args.leadBuyer))}</dd>
                <dt>Bids</dt>
                <dd>
                  {Number(cert.args.bidCount)} sealed, spread {fmtPct(cert.args.bidLow)}–{fmtPct(cert.args.bidHigh)}
                </dd>
                {cert.args.justification != null && (
                  <>
                    <dt>Justification</dt>
                    <dd>{String(cert.args.justification)}</dd>
                  </>
                )}
                <dt>Bid tabulation</dt>
                <dd>
                  <HashChip hash={String(cert.args.bidTabulationHash)} />
                </dd>
              </dl>
              {stage === 'Bidding' && (
                <div className="actions">
                  <button className="btn primary" type="button" disabled={!!busy} onClick={applyResult}>
                    {busy === 'applyResult' ? 'Signing…' : 'Apply result to deal'}
                  </button>
                  <span className="hint">The certificate exists but the deal has not advanced — finish the apply.</span>
                </div>
              )}
            </div>
          ) : sealedBook && rosterSize > 0 && ranked.length >= rosterSize ? (
            <div className="stack g3">
              <p className="hint" style={{ marginTop: 0 }}>
                All {rosterSize} bids revealed. Nominate the lead — its bid <b>becomes</b> the clearing price
                for everyone. Picking below the best bid requires a justification, on the record.
              </p>
              <table className="data">
                <thead>
                  <tr>
                    <th aria-label="Nominate" />
                    <th>Bidder</th>
                    <th>% of NAV</th>
                    <th>Capacity</th>
                  </tr>
                </thead>
                <tbody>
                  {ranked.map((r, i) => (
                    <tr key={r.contractId}>
                      <td>
                        <input
                          type="radio"
                          name="lead"
                          aria-label={`Nominate ${shortParty(String(r.args.buyer))}`}
                          checked={leadCid === r.contractId}
                          onChange={() => setLeadCid(r.contractId)}
                        />
                      </td>
                      <td className="nm mono">{shortParty(String(r.args.buyer))}{i === 0 ? ' · highest' : ''}</td>
                      <td>{fmtPct(r.args.pctOfNav)}</td>
                      <td>{fmtM(r.args.capacity)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {leadNotHighest && (
                <div className="form-row">
                  <label htmlFor="lead-just">Justification — required when the lead is not the highest bid</label>
                  <textarea
                    id="lead-just"
                    className="input"
                    rows={2}
                    value={justification}
                    onChange={(e) => setJustification(e.target.value)}
                    placeholder="e.g. certainty of close — the top bid is conditional on financing"
                  />
                </div>
              )}
              <div className="actions">
                <button
                  className="btn primary"
                  type="button"
                  disabled={!!busy || !leadCid || needJustification}
                  onClick={selectLeadAndDerive}
                >
                  {busy === 'selectLead' ? 'Signing…' : 'Select lead & derive price'}
                </button>
                {!leadCid && <span className="hint">Nominate a lead first.</span>}
                {needJustification && <span className="hint">A below-best lead needs a justification — the ledger enforces it.</span>}
              </div>
            </div>
          ) : sealedBook || attested ? (
            <div className="stack g3">
              <span className="chip sealed">Book sealed — awaiting reveals</span>
              <p className="hint" style={{ margin: 0 }}>
                {ranked.length} of {rosterSize || '?'} revealed. Each buyer unseals against its own invite —
                you see a bid only once its buyer reveals it to you.
              </p>
            </div>
          ) : bookProp ? (
            <div className="stack g3">
              <span className="chip pending">Awaiting LPAC attestation</span>
              <p className="hint" style={{ margin: 0 }}>
                The sealed roster is with the LPAC — it signs that the book is complete before any reveal.
              </p>
            </div>
          ) : stage === 'Bidding' && sol ? (
            (() => {
              const deadline = Date.parse(String(sol.args.bidDeadline));
              const passed = nowMs >= deadline;
              const minBids = Number(sol.args.minBids);
              const short = markers.length < minBids;
              return (
                <div className="stack g3">
                  <p className="hint" style={{ marginTop: 0 }}>
                    <b>{markers.length} of {minBids}</b> finalists filed — amounts blind to you. You committed
                    to this window before seeing a single bid.
                  </p>
                  <div className="actions">
                    <button
                      className="btn primary"
                      type="button"
                      disabled={!!busy || !passed || short}
                      onClick={closeBiddingWindow}
                    >
                      {busy === 'closeBidding' ? 'Signing…' : 'Close bidding'}
                    </button>
                    {!passed ? (
                      <span className="hint">
                        Window closes in {Math.max(0, Math.ceil((deadline - nowMs) / 1000))}s — the ledger
                        rejects an early close.
                      </span>
                    ) : short ? (
                      <span className="hint">Book is thinner than your committed minimum of {minBids} — it cannot seal.</span>
                    ) : null}
                  </div>
                </div>
              );
            })()
          ) : deal && stage === 'Setup' ? (
            <div className="stack g3">
              <div className="actions">
                <button className="btn primary" type="button" disabled={!!busy} onClick={openBiddingWindow}>
                  {busy === 'openBidding' ? 'Signing…' : 'Open bidding — 3 finalists, 2-minute window'}
                </button>
              </div>
              <p className="hint">
                Fixes your competition commitment on-ledger — deadline and a minimum book of 3 — before you
                can see a single bid.
              </p>
            </div>
          ) : (
            <p className="hint" style={{ marginTop: 0 }}>
              {deal ? 'The auction is complete for this stage.' : 'Open the closing room first.'}
            </p>
          )}
        </Card>
      )}

      {show('elections') && (
        <Card title="Open elections">
          <div className="stack g3">
            <div className="actions">
              <button
                className="btn primary"
                type="button"
                disabled={!!busy || !deal || !deal.args.clearingPrice || electionPhase !== 'ready'}
                onClick={openElections}
              >
                {busy === 'elect' ? 'Signing…' : ELECTIONS[electionPhase].label}
              </button>
            </div>
            <p className="hint">{ELECTIONS[electionPhase].hint}</p>
          </div>
        </Card>
      )}

      {show('ceremony') && (
        <IssueUnitsGate
          unitsToIssue={facts.unitsToIssue}
          checks={ceremonyChecks}
          hasBasis={!!have.basis}
          busy={busy === 'close'}
          issued={!!receipt}
          issuedUnits={receipt ? Number(receipt.args.totalUnits) : facts.unitsToIssue}
          updateId={closeUpdateId}
          onIssue={close}
          onInspect={inspector.open}
        />
      )}

      {show('settlement') && (
      <Card title="Settlement — GP-signable backstage">
        <p className="hint" style={{ marginTop: 0 }}>
          Each step is a real command signed by the GP custodian. The counterparty accepts (buyer/LP delegations,
          LP interest + participation) are signed in those seats; run Close once they are in.
        </p>
        <div className="taskq" style={{ marginTop: 14 }}>
          {/* No "Sign auction certificate" row: the certificate is signatory gp+lpac and
              only SelectLead can mint it — `have.cert` flips true via the auction card. */}
          <StepRow id="factory" label="Create registry allocation factory" done={!!have.factory} onClick={createFactory} />
          <StepRow id="psa" label="Sign purchase agreement (at the certificate price)" done={!!have.psa} onClick={createPsa} disabled={!have.cert} />
          {/* No leg amounts on screen — this seat's own KPI tile says amounts are sealed. The
              commands still carry the figures (the demo's Close is pre-parameterised). */}
          <StepRow id="allocUnit" label="Mint + allocate unit leg → buyer" done={!!have.allocUnit} onClick={allocUnit} disabled={!have.factory} />
          <StepRow id="allocRoll" label="Mint + allocate rolled-unit leg → rolling LP" done={!!have.allocRoll} onClick={allocRoll} disabled={!have.factory} />
          <StepRow id="allocCash" label="Mint + allocate cash leg → exiting LP" done={!!have.allocCash} onClick={allocCash} disabled={!have.factory} />
          <StepRow id="basis" label="Assemble issuance basis" done={!!have.basis} onClick={createBasis} disabled={!have.cert || !have.psa || !have.valuation || !have.opinion || !have.consent} />
          <StepRow id="deleg-buyer" label="Propose exec delegation → buyer" done={!!have.delegBuyer} onClick={() => proposeDelegation(counter.buyer, 'buyer')} />
          <StepRow id="deleg-exiting LP" label="Propose exec delegation → exiting LP" done={!!have.delegExiting} onClick={() => proposeDelegation(counter.lpExiting, 'exiting LP')} />
          <StepRow id="deleg-rolling LP" label="Propose exec delegation → rolling LP" done={!!have.delegRolling} onClick={() => proposeDelegation(counter.lpRolling, 'rolling LP')} />
          <StepRow id="interest-exiting LP" label="Offer old-fund interest → exiting LP" done={!!have.interestExiting} onClick={() => offerInterest(counter.lpExiting, DEMO.exitingNav, 'exiting LP')} />
          <StepRow id="interest-rolling LP" label="Offer old-fund interest → rolling LP" done={!!have.interestRolling} onClick={() => offerInterest(counter.lpRolling, DEMO.rollingNav, 'rolling LP')} />
          <StepRow id="accpart-exiting LP" label="Accept exiting-LP participation" done={!!have.accPartExiting} onClick={() => acceptParticipation(counter.lpExiting, 'exiting LP')} />
          <StepRow id="accpart-rolling LP" label="Accept rolling-LP participation" done={!!have.accPartRolling} onClick={() => acceptParticipation(counter.lpRolling, 'rolling LP')} />
        </div>
      </Card>
      )}

      <ErrNote err={err} note={note} />
    </div>
  );
}
