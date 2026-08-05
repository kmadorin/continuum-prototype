// Custody seam: every persona view drives its OWN on-ledger actions, but signing
// now happens in the CUSTODY BACKEND, not the browser. `submit(commands)` POSTs to
// `/action`; the backend signs with the SESSION party's key (chosen from this tab's
// Bearer token — the client cannot pick a party) and returns `{updateId}`.
// Reads go through the backend's per-party proxy (`HttpLedgerClient('/api')`, which
// forces the session party's projection). Party ids come from the PUBLIC `/registry`.
//
// SECURITY: NO key material in the browser. There is no client-side signing, no
// mnemonic, no private key. Only the backend's non-secret signed identity token is
// held (per-tab, in sessionStorage — see lib/authToken.ts). The command
// shapes + demo economics are copied verbatim from app/scripts/close-wallets.ts,
// proven against continuum-contracts 1.1.0 on 5N devnet.
import { useMemo } from 'react';
import { HttpLedgerClient } from '../../../ledger-client/src/client';
import type { ActiveContract, JsCommand } from '../../../ledger-client/src/types';
import { VALUATION_SHA256, FAIRNESS_SHA256 } from '../../../custody/docs/hashes';
import { useSession } from '../state/WalletSession';
import { useToast } from '../state/Toast';
import { authFetch, authHeaders } from './authToken';

// Per-party reads proxy (session-scoped). Inject a fetchImpl that attaches this tab's
// Bearer token so the backend can pick the party.
export const reads = new HttpLedgerClient('/api', (input, init = {}) =>
  fetch(input, { ...init, headers: authHeaders(init.headers) }));

// Fully-qualified create/exercise template ids the deployed 1.1.0 contracts
// expect (#package:Module:Entity). Verbatim from close-wallets.ts `T`.
export const T = {
  deal: '#continuum-contracts:Continuum.Deal:ContinuationDeal',
  holding: '#continuum-contracts:Continuum.Registry:RegistryHolding',
  factory: '#continuum-contracts:Continuum.Registry:RegistryAllocationFactory',
  alloc: '#continuum-contracts:Continuum.Registry:RegistryAllocation',
  execDeleg: '#continuum-contracts:Continuum.Registry:ExecDelegation',
  execDelegProp: '#continuum-contracts:Continuum.Registry:ExecDelegationProposal',
  valuation: '#continuum-contracts:Continuum.Valuation:ValuationReport',
  opinion: '#continuum-contracts:Continuum.Valuation:FairnessOpinion',
  cert: '#continuum-contracts:Continuum.Auction:AuctionCertificate',
  sealedBid: '#continuum-contracts:Continuum.Auction:SealedBid',
  election: '#continuum-contracts:Continuum.Election:LPElection',
  // The contentless markers. A SealedBid / LPElection has ONE signatory and no observers —
  // nobody else can ever see it, the GP included. These carry no amounts and are observed by
  // the GP (and, for bids, the LPAC), so oversight can count WHO responded without learning
  // WHAT they said. They are what makes "private inputs, aggregate oversight" true rather
  // than a slogan: without them the GP's deal page is blind to its own auction.
  bidFiled: '#continuum-contracts:Continuum.Auction:BidFiled',
  electionFiled: '#continuum-contracts:Continuum.Election:ElectionFiled',
  // The auction protocol. A bid stays sealed until its own buyer reveals it against
  // a per-buyer invite, so no rival ever observes another's price — before OR after.
  solicitation: '#continuum-contracts:Continuum.Auction:Solicitation',
  revealedBid: '#continuum-contracts:Continuum.Auction:RevealedBid',
  revealInvite: '#continuum-contracts:Continuum.Auction:RevealInvite',
  bookProposal: '#continuum-contracts:Continuum.Auction:BookSealProposal',
  sealedBook: '#continuum-contracts:Continuum.Auction:SealedBook',
  bookAttestation: '#continuum-contracts:Continuum.Auction:BookAttestation',
  allocTicket: '#continuum-contracts:Continuum.Auction:AllocationTicket',
  buyerAlloc: '#continuum-contracts:Continuum.Auction:BuyerAllocation',
  consent: '#continuum-contracts:Continuum.Consent:LPACConsent',
  psa: '#continuum-contracts:Continuum.Issuance:PurchaseAgreement',
  basis: '#continuum-contracts:Continuum.Issuance:IssuanceBasis',
  interest: '#continuum-contracts:Continuum.Participation:OldFundInterest',
  interestOffer: '#continuum-contracts:Continuum.Participation:OldFundInterestOffer',
  dealPart: '#continuum-contracts:Continuum.Participation:DealParticipation',
  accPart: '#continuum-contracts:Continuum.Participation:AcceptedParticipation',
  receipt: '#continuum-contracts:Continuum.Deal:SettlementReceipt',
  disclosure: '#continuum-contracts:Continuum.Deal:FairnessDisclosure',
  allocFactoryIface:
    '#splice-api-token-allocation-instruction-v1:Splice.Api.Token.AllocationInstructionV1:AllocationFactory',
} as const;

// `activeContracts({ templateId })` matches on `endsWith`, so a short suffix is
// enough for reads (the returned id is `<pkgId>:Module:Entity`).
export const R = {
  deal: 'Deal:ContinuationDeal',
  holding: 'Registry:RegistryHolding',
  factory: 'Registry:RegistryAllocationFactory',
  alloc: 'Registry:RegistryAllocation',
  execDeleg: 'Registry:ExecDelegation',
  execDelegProp: 'Registry:ExecDelegationProposal',
  valuation: 'Valuation:ValuationReport',
  opinion: 'Valuation:FairnessOpinion',
  cert: 'Auction:AuctionCertificate',
  sealedBid: 'Auction:SealedBid',
  election: 'Election:LPElection',
  bidFiled: 'Auction:BidFiled',
  electionFiled: 'Election:ElectionFiled',
  solicitation: 'Auction:Solicitation',
  revealedBid: 'Auction:RevealedBid',
  revealInvite: 'Auction:RevealInvite',
  bookProposal: 'Auction:BookSealProposal',
  sealedBook: 'Auction:SealedBook',
  bookAttestation: 'Auction:BookAttestation',
  allocTicket: 'Auction:AllocationTicket',
  buyerAlloc: 'Auction:BuyerAllocation',
  consent: 'Consent:LPACConsent',
  psa: 'Issuance:PurchaseAgreement',
  basis: 'Issuance:IssuanceBasis',
  interest: 'Participation:OldFundInterest',
  interestOffer: 'Participation:OldFundInterestOffer',
  dealPart: 'Participation:DealParticipation',
  accPart: 'Participation:AcceptedParticipation',
  receipt: 'Deal:SettlementReceipt',
  disclosure: 'Deal:FairnessDisclosure',
} as const;

// Well-known counterparties + their custodians, populated ONCE from the PUBLIC
// `/registry` (party ids are public; NO keys are ever included). The signed-in
// role always acts as its OWN session party (enforced server-side); references to
// the OTHER seats resolve to these ids so the wired commands typecheck and submit.
export const counter: Record<
  'gp' | 'buyer' | 'buyerB' | 'buyerC' | 'lpExiting' | 'lpRolling' | 'lpac',
  string
> = {
  gp: '',
  buyer: '',
  // Two rival finalists. A one-bid "competitive process" would make every ILPA
  // disclosure vacuous — a count of 1, a spread of nothing, a selection that could
  // not have gone another way. buyerB has a seat you can sign into (the losing
  // bidder's view is the demo's sharpest moment); buyerC is backend-held.
  buyerB: '',
  buyerC: '',
  lpExiting: '',
  lpRolling: '',
  lpac: '',
};

/** role → custodian display name (from `/registry`). For institutional chrome. */
export const custodians: Record<string, string> = {};

let registryLoaded = false;

/**
 * Fetch the PUBLIC registry once and populate `counter` + `custodians` in place
 * (views hold a live reference to the same objects). Idempotent.
 */
export async function loadRegistry(): Promise<void> {
  if (registryLoaded) return;
  const r = await fetch('/registry', { credentials: 'include' });
  if (!r.ok) throw new Error(`/registry → ${r.status}`);
  const body = await r.json();
  Object.assign(counter, body?.parties ?? {});
  Object.assign(custodians, body?.custodians ?? {});
  // Demo epoch: the backend rotates the four on-ledger join/identity keys on reset.
  // Adopt them so every read scopes to the current epoch (pristine after a reset).
  if (body?.deal) {
    DEAL_ID = body.deal.dealId ?? DEAL_ID;
    DEMO.cv = body.deal.cv ?? DEMO.cv;
    DEMO.unit = body.deal.unit ?? DEMO.unit;
    DEMO.usdc = body.deal.usdc ?? DEMO.usdc;
  }
  registryLoaded = true;
}

// Demo economics — the SAME cap table scripts/close-wallets.ts proves headless on devnet,
// so a cross-tab live run ties out. Change one and you must change the other: they diverged
// once (this comment claimed identity while the script still ran the old two-leg close), and
// nothing caught it because no code imports the script — only the docs cite it.
// dealId ('M1') is the join key across SealedBid/LPElection/certs/basis; it is
// deliberately distinct from the deal's human-readable `cv`.
// dealId + cv + unit + usdc are epoch-scoped: loadRegistry() overwrites them from
// /registry so a demo "Reset" (which bumps the backend epoch) points every read at a
// fresh, empty deal. `let` so the live ESM binding updates across importers.
export let DEAL_ID = 'M1';
export const DEMO = {
  cv: 'Meridian CV I',
  fund: 'Meridian Growth Fund III',
  asset: 'Project Atlas',
  // NOT an input any more. Nothing submits this: the clearing price is read off the
  // winning bid inside SelectLead. It survives only as the EXPECTED outcome that the
  // settlement numbers below are derived from, and the UI asserts the certificate
  // agrees with it. If the auction produced something else, the screens follow the
  // certificate, not this constant.
  clearingPct: '0.96',
  // ── the cap table ──────────────────────────────────────────────────────────────
  // $500M institutional scale — matches the Kroll valuation report ($500M NAV, $480–520M
  // range). The CV buys the asset from the old fund at 96% of that: a $480M PurchaseAgreement.
  refNav: '500000000.0',
  reconciledNav: '500000000.0',
  psaPrice: '480000000.0',
  // The LP base is modelled as TWO positions that sum to refNav — the same identity
  // Clearing.daml uses (`refNav = rollNav + sellNav`). Every per-seat number below is
  // derived from these, so no screen can promise a figure the close does not pay.
  exitingNav: '300000000.0', // the exiting LP's stake — sells
  rollingNav: '200000000.0', // the rolling LP's stake — rolls
  // The three legs of the atomic close. The two UNIT legs must sum to psaPrice, which
  // Deal.daml's Close asserts on-ledger (conservation): 288M + 192M = 480M.
  buyerUnits: '288000000.0', // 96% × 300M — the buyer funds the cash paid to the seller
  rollerUnits: '192000000.0', // 96% × 200M — the roller's stake, repriced into CV units
  cashAmt: '288000000.0', // 96% × 300M — proceeds to the exiting LP
  navLow: '480000000.0',
  navHigh: '520000000.0',
  // Real sha256 of the anchored documents (so the Valuation tab's Verify matches on-ledger).
  contentHash: VALUATION_SHA256,
  fairnessContentHash: FAIRNESS_SHA256,
  fairnessHash: 'continuum-fairness-v1',
  closeDate: '2026-06-30',
  electionDeadline: '2026-12-31T00:00:00Z',
  usdc: 'USDC',
  unit: 'MERIDIAN-CV-I',
};

// The bid book lives in app/bid-book.ts — one definition shared with the devnet driver
// and the fixture generator, because its strings are hashed verbatim into each bid's
// commitment and the certificate's tabulation digest.
export { BID_BOOK, BID_BOOK_LIST, BIDDER_ROLES, LEAD_ROLE } from '../../../bid-book';
export type { BidBookEntry, BidderRole } from '../../../bid-book';

/** An LP's own stake in the old fund. The two positions sum to the deal's reference NAV. */
export const positionNav = (role: 'lpExiting' | 'lpRolling'): number =>
  Number(role === 'lpRolling' ? DEMO.rollingNav : DEMO.exitingNav);

/**
 * What a position is worth at the clearing price — cash if you sell, CV units if you roll.
 * Both sides are priced at the SAME clearing price: Clearing.daml mints
 * `rollerUnits = roundDollar (clearing × rollNav)`, so a roll is not a par-value swap.
 */
export const atClearing = (nav: number, clearingPct: number): number => Math.round(nav * clearingPct);

export const shortParty = (p?: string | null): string => (p ? p.split('::')[0] : '—');
const shortId = (id?: string): string => (id ? (id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id) : '—');

/** Result of a custody-signed submit. `contract` present only if `awaitTemplate` matched. */
export type SubmitResult = { updateId?: string; contract?: ActiveContract };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll the party's ACS until a contract of `templateSuffix` appears; newest wins.
 *
 * `match` narrows to the contract the caller just created. WITHOUT it this returns the newest
 * contract of that template in the whole ACS — which on this append-only devnet can be a PRIOR
 * epoch's contract, since a reset never archives. That is not hypothetical for the templates
 * whose ids do not rotate: the GP is the registry `admin`, so its ACS holds every
 * `MERIDIAN-CV-I` holding ever minted (including other parties'), and the mint→allocate step
 * feeds this contract id straight into `inputHoldingCids`. Pass a `match` whenever the
 * template is not unique per epoch.
 */
async function pollForContract(
  party: string,
  templateSuffix: string,
  match?: (c: ActiveContract) => boolean,
  tries = 8,
  delayMs = 700,
): Promise<ActiveContract | undefined> {
  for (let i = 0; i < tries; i++) {
    await sleep(delayMs);
    const acs = await reads.activeContracts(party, { templateId: templateSuffix });
    const hits = match ? acs.filter(match) : acs;
    if (hits.length) return hits[hits.length - 1];
  }
  return undefined;
}

export type Ledger = ReturnType<typeof useLedger>;

/**
 * The signing + reading surface for a persona view. `me` is the logged-in party.
 * `submit` routes through the custody backend — the browser holds no key.
 */
export function useLedger() {
  const { party, custodianName } = useSession();
  const toast = useToast();
  return useMemo(() => {
    const me = party as string;
    return {
      me,
      reads,
      /** This role's OWN per-party ACS projection for `templateSuffix`. */
      myAcs: (templateSuffix: string) => reads.activeContracts(me, { templateId: templateSuffix }),
      /**
       * ONE full-ACS read, sliced locally per suffix. `activeContracts` sends a WildcardFilter
       * and filters by template suffix client-side (see ledger-client), so N `myAcs(suffix)`
       * calls in one `Promise.all` were N identical full-ACS downloads over the wire — the
       * backend's per-party read cache collapsed them upstream, but every payload still
       * crossed browser↔backend. Same inputs, same outputs (same `endsWith` match, same
       * order), one transfer.
       *
       * Every fan-out poll tick reads through this; `myAcs` remains for genuine one-off
       * reads. Test doubles must serve BOTH shapes from one fixture — see `test/acs.ts`.
       */
      myAcsMany: async (suffixes: string[]): Promise<ActiveContract[][]> => {
        // Pass an explicit (empty) opts so the call shape stays `(party, opts)` like every
        // other read — mocks and assertions match on it.
        const all = await reads.activeContracts(me, {});
        return suffixes.map((s) => all.filter((c) => c.templateId?.endsWith(s)));
      },
      /** Another party's projection (backend forces the session party, so honest). */
      acsOf: (p: string, templateSuffix: string) =>
        reads.activeContracts(p, { templateId: templateSuffix }),
      /**
       * Submit commands — the CUSTODY BACKEND signs with the session party's key.
       * Pass `awaitTemplate` to poll for and return the created contract.
       */
      submit: async (
        commands: JsCommand[],
        awaitTemplate?: string,
        awaitMatch?: (c: ActiveContract) => boolean,
      ): Promise<SubmitResult> => {
        const tid = toast.show(`signing via ${custodianName ?? 'custodian'}…`, 'pending');
        try {
          const r = await authFetch('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands }),
          });
          const txt = await r.text();
          if (!r.ok) {
            let msg = txt;
            try {
              msg = JSON.parse(txt)?.error ?? txt;
            } catch {
              /* non-JSON error body */
            }
            throw new Error(msg || `action failed (${r.status})`);
          }
          const body = txt ? JSON.parse(txt) : {};
          const updateId: string | undefined = body?.updateId;
          toast.update(tid, `committed · updateId ${shortId(updateId)}`, 'success', updateId);
          const result: SubmitResult = { updateId };
          if (awaitTemplate) {
            const contract = await pollForContract(me, awaitTemplate, awaitMatch);
            if (contract) result.contract = contract;
          }
          return result;
        } catch (e) {
          toast.update(tid, e instanceof Error ? e.message : String(e), 'error');
          throw e;
        }
      },
    };
  }, [party, custodianName, toast]);
}
