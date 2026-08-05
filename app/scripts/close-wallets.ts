// app/scripts/close-wallets.ts — THE THESIS PROOF: a full continuation-fund close on
// LIVE devnet assembled ENTIRELY from single-party EXTERNAL-WALLET signatures.
// 8 real wallets (gp, 3 bidding buyers, 2 LPs, lpac, valuer), each holds its own Ed25519
// key and signs its OWN transactions via interactive submission. The clearing price is
// DERIVED from a real sealed-bid auction (commit → seal → reveal → SelectLead), never
// typed by the GP. Multi-party authority is built via
// propose-accept (ExecDelegationProposal→EDP_Accept, OldFundInterestOffer→OFI_Accept,
// DealParticipation→Accept), NOT multi-actAs — because Canton 3.5 interactive submission
// is single-party-only. The gp-only Close consumes the pre-signed authority.
// Run: cd app && node --experimental-strip-types --env-file=.env scripts/close-wallets.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { HttpLedgerClient } from '../ledger-client/src/client';
import { WalletClient } from '../ledger-client/src/wallet';
import { keyFromMnemonic, generateMnemonic, type Ed25519Key } from '../ledger-client/src/ed25519';
import { VALUATION_SHA256, FAIRNESS_SHA256, PSA_SHA256 } from '../custody/docs/hashes';
import { BID_BOOK_LIST } from '../bid-book';
// The ONE implementation of the commitment/tabulation format, shared with the browser
// (lifecycle-check.ts already proves the import works from a Node script). A local copy
// here would fail late — at reveal, on a bid already sealed.
import { commitOf } from '../web/src/lib/auctionHash';

const API = 'https://ledger-api.validator.devnet.sandbox.fivenorth.io';
const AUTH = 'https://auth.sandbox.fivenorth.io/application/o/token/';
const NS = '1220a14ca128063b8dc9d1ebb0bd22633be9f2168500f4dbc1ecaeb1855b14e5acf8';
const EXISTING_GP = `continuum-gp-demo::${NS}`; // only used to discover the synchronizer id
const SCRATCH = '/private/tmp/claude-501/-Users-kirillmadorin-Projects-hackathons-canton/0827f303-84e0-4d70-ad1e-817b0a1a48de/scratchpad';

// ---- transport auth: shared M2M JWT (authorization comes from party signatures) ----
async function getToken(): Promise<string> {
  const secret = process.env.FN_SECRET || readFileSync(`${SCRATCH}/.fn_secret`, 'utf8').trim();
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: 'validator-devnet-m2m', client_secret: secret, audience: 'validator-devnet-m2m', scope: 'daml_ledger_api' });
  const r = await fetch(AUTH, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  if (!r.ok) throw new Error(`token: ${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}
// 20s-timeout fetch that injects the transport Bearer (anti-hang)
function authFetchFactory(token: string): typeof fetch {
  return (async (url: any, init: any = {}) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try {
      return await fetch(url, { ...init, signal: ctl.signal, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
    } finally { clearTimeout(t); }
  }) as unknown as typeof fetch;
}

const T = {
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
  solicitation: '#continuum-contracts:Continuum.Auction:Solicitation',
  bidFiled: '#continuum-contracts:Continuum.Auction:BidFiled',
  bookProp: '#continuum-contracts:Continuum.Auction:BookSealProposal',
  sealedBook: '#continuum-contracts:Continuum.Auction:SealedBook',
  revealInvite: '#continuum-contracts:Continuum.Auction:RevealInvite',
  revealedBid: '#continuum-contracts:Continuum.Auction:RevealedBid',
  election: '#continuum-contracts:Continuum.Election:LPElection',
  consent: '#continuum-contracts:Continuum.Consent:LPACConsent',
  psa: '#continuum-contracts:Continuum.Issuance:PurchaseAgreement',
  basis: '#continuum-contracts:Continuum.Issuance:IssuanceBasis',
  interest: '#continuum-contracts:Continuum.Participation:OldFundInterest',
  interestOffer: '#continuum-contracts:Continuum.Participation:OldFundInterestOffer',
  dealPart: '#continuum-contracts:Continuum.Participation:DealParticipation',
  accPart: '#continuum-contracts:Continuum.Participation:AcceptedParticipation',
  receipt: '#continuum-contracts:Continuum.Deal:SettlementReceipt',
  allocFactoryIface: '#splice-api-token-allocation-instruction-v1:Splice.Api.Token.AllocationInstructionV1:AllocationFactory',
};

const RUN = Date.now();
const CV = `Meridian CV I ${RUN}`;
// The deal's join key, distinct from the display-only cv. OpenBidding stamps it onto the
// Solicitation, the certificate inherits it, and ValidateIssuance binds every antecedent
// (valuation, fairness, consent, PSA, basis) to it. SettlementReceipt still keys on cv.
const DEAL_ID = 'M1';
// $500M institutional scale — matches the Kroll valuation report ($500M NAV, $480–520M range).
//
// THE CAP TABLE (kept identical to web/src/lib/useLedger.ts DEMO — this script is the
// headless proof of the SAME close the UI performs, so the two must not drift again).
// The LP base is two positions summing to refNav, the identity Clearing.daml states
// (refNav = rollNav + sellNav): the exiting LP holds $300M and sells, the rolling LP holds
// $200M and rolls. Every figure below derives from that, so no seat is paid a number its
// screen did not promise.
const clearingPct = '0.96', refNav = '500000000.0', reconciledNav = '500000000.0';
const psaPrice = '480000000.0';
const exitingNav = '300000000.0'; // the exiting LP's stake — sells
const rollingNav = '200000000.0'; // the rolling LP's stake — rolls
// The three legs. Deal.daml's Close asserts `unitTotal == basis.psaPrice` on-ledger, so the
// two UNIT legs must sum to psaPrice: 288M + 192M = 480M.
const buyerUnits = '288000000.0'; // 96% × 300M — the buyer funds the cash paid to the seller
const rollerUnits = '192000000.0'; // 96% × 200M — the roller's stake, repriced into CV units
const cashAmt = '288000000.0'; // 96% × 300M — proceeds to the exiting LP
const fairnessHash = 'continuum-fairness-v1', contentHash = 'deadbeef';
// The bid book: Northbeam (buyer) WINS, so the DERIVED clearing price lands on the
// demo's 0.96 and every settlement figure below is unchanged. One definition, shared
// with the web app and the fixture generator (app/bid-book.ts).
const BOOK = BID_BOOK_LIST;
const saltOf = (role: string) => `salt-${role}-${RUN}`;
// The window only needs to outlive the three FileBid submissions (each ~1 signed tx +
// a short poll); CloseBidding then waits the remainder out. See the note at OpenBidding.
const BID_WINDOW_MS = 45_000;
const NOW = new Date().toISOString(), CLOSE_DATE = '2026-06-30', ELECTION_DEADLINE = '2026-12-31T00:00:00Z';
const USDC = 'USDC', UNIT = 'MERIDIAN-CV-I';

type Wallet = { party: string; key: Ed25519Key; fp: string; mnemonic: string };
const suffix = (tid: string) => tid.split(':').slice(1).join(':');

async function main() {
  console.log(`\n=== Continuum FULL WALLET CLOSE (run ${RUN}) ===`);
  const token = await getToken();
  const authFetch = authFetchFactory(token);
  const reads = new HttpLedgerClient(API, authFetch);
  const wallet = new WalletClient(API, reads, authFetch);
  const sync = await wallet.discoverSynchronizer(EXISTING_GP);
  console.log('synchronizer:', sync, '\n');

  // ── onboard 4 external wallets, each its own key ────────────────────────────
  const W: Record<string, Wallet> = {};
  // 6 wallets: the independent VALUER (Kroll) signs the ValuationReport (agent ≠ gp ≠ lpac),
  // and the ROLLING LP is a first-class counterparty — it accepts a delegation and an old-fund
  // interest, and receives its own repriced unit leg. Rolling out of the old fund is still
  // leaving the old fund, so its interest burns in the same atomic Close as the seller's.
  // buyerB/buyerC are the syndicate bidders: a sealed-bid book needs competition.
  for (const role of ['gp', 'buyer', 'buyerB', 'buyerC', 'lpExiting', 'lpRolling', 'lpac', 'valuer']) {
    console.log(`onboarding ${role}...`);
    const mnemonic = generateMnemonic();
    const key = keyFromMnemonic(mnemonic);
    const { partyId, fingerprint } = await wallet.onboard(`continuum-${role}-${RUN.toString().slice(-6)}`, key);
    W[role] = { party: partyId, key, fp: fingerprint, mnemonic };
    console.log(`  ${role} = ${partyId}`);
  }
  const gp = W.gp.party, buyer = W.buyer.party, buyerB = W.buyerB.party, buyerC = W.buyerC.party, lp = W.lpExiting.party, roller = W.lpRolling.party, lpac = W.lpac.party, valuer = W.valuer.party;

  // ── SECURITY: party ids → public registry; keys → gitignored file (never commit) ──
  writeFileSync(new URL('../party-registry.json', import.meta.url),
    JSON.stringify({ namespace: NS, synchronizerId: sync, packageName: 'continuum-contracts',
      parties: { gp, buyer, buyerB, buyerC, lpExiting: lp, lpRolling: roller, lpac, valuer } }, null, 2));
  const keysPath = new URL('../wallet-keys.json', import.meta.url);
  const ignored = execSync('git check-ignore app/wallet-keys.json || true', { cwd: `${process.cwd()}/..` }).toString().trim();
  if (!ignored.endsWith('wallet-keys.json')) throw new Error('REFUSING to write keys: app/wallet-keys.json is NOT gitignored');
  writeFileSync(keysPath, JSON.stringify(Object.fromEntries(Object.entries(W).map(([r, w]) => [r, { mnemonic: w.mnemonic, fingerprint: w.fp, party: w.party }])), null, 2));
  console.log('\nwrote party-registry.json (public) + wallet-keys.json (gitignored)\n');

  let step = 0;
  // sign `cmds` with `role`'s wallet, then return the newest cid of `findTid` visible to `readAs` matching `pred`
  const act = async (role: string, label: string, cmds: any[], findTid?: string, readAs?: string, pred?: (a: any) => boolean): Promise<string> => {
    const w = W[role];
    const rp = readAs ?? w.party;
    const before = findTid ? new Set((await reads.activeContracts(rp, { templateId: suffix(findTid) })).map(a => a.contractId)) : new Set();
    const r = await wallet.submitSigned(w.party, w.key, w.fp, cmds);
    console.log(`  [${String(++step).padStart(2, '0')}] ${role.padEnd(9)} ${label.padEnd(26)} updateId=${r.updateId ?? '(async)'}`);
    if (!findTid) return '';
    // poll for the new cid (execute is async)
    for (let i = 0; i < 10; i++) {
      let after = (await reads.activeContracts(rp, { templateId: suffix(findTid) })).filter(a => !before.has(a.contractId));
      if (pred) after = after.filter(pred);
      if (after.length) return after[after.length - 1].contractId;
      await new Promise(res => setTimeout(res, 700));
    }
    throw new Error(`${label}: created contract of ${findTid} not found in ${role}'s view`);
  };

  // ── gp-wallet creates its OWN registry factory (seeded one has a different admin) ──
  console.log('--- gp registry factory + deal setup ---');
  const factoryCid = await act('gp', 'create factory', [{ CreateCommand: { templateId: T.factory, createArguments: { admin: gp } } }], T.factory, gp, (a: any) => a.args.admin === gp);

  // ── deal Setup → Electing (gp signs SetClearing/OpenElections; LPAC signs RecordConsent) ──
  let dealCid = await act('gp', 'create deal', [{ CreateCommand: { templateId: T.deal, createArguments: {
    gp, vehicle: gp, oldFund: gp, lpac, regulator: lpac, room: [buyer, lp, roller],
    fund: 'Meridian Growth Fund III', cv: CV, dealId: DEAL_ID, asset: 'Project Atlas', refNav,
    electionDeadline: ELECTION_DEADLINE, clearingPrice: null, gpCommitment: '0.0', carryCrystallized: '0.0', stage: 'Setup' } } }],
    T.deal, gp, (a: any) => a.args.cv === CV);
  const advance = async (role: string, choice: string, arg: any) => {
    dealCid = await act(role, `deal.${choice}`, [{ ExerciseCommand: { templateId: T.deal, contractId: dealCid, choice, choiceArgument: arg } }], T.deal, gp, (a: any) => a.args.cv === CV);
  };
  // poll for a contract already expected to exist in `as`'s view (no before-diff)
  const findOne = async (tid: string, as: string, pred: (a: any) => boolean, what: string): Promise<any> => {
    for (let i = 0; i < 12; i++) {
      const hits = (await reads.activeContracts(as, { templateId: suffix(tid) })).filter(pred);
      if (hits.length) return hits[hits.length - 1];
      await new Promise(r => setTimeout(r, 700));
    }
    throw new Error(`${what}: not found in view of ${as}`);
  };

  // ── THE AUCTION: Setup → Bidding → sealed book → reveals → derived price ─────
  // The GP fixes its competition commitment (deadline + minBids) BEFORE any bid exists.
  // TIME MODEL: devnet runs on wall-clock ledger time and FileBid asserts now < deadline,
  // so a past deadline is impossible — the deadline goes a short window into the future,
  // the three bids file inside it, and the script then WAITS it out before CloseBidding
  // (which asserts now >= deadline). 45s comfortably covers 3 signed txs + polling.
  console.log('\n--- sealed-bid auction (the price is derived, not typed) ---');
  const bidDeadlineMs = Date.now() + BID_WINDOW_MS;
  await advance('gp', 'OpenBidding', { bidDeadline: new Date(bidDeadlineMs).toISOString(), finalists: [buyer, buyerB, buyerC], minBids: 3 });
  const solCid = (await findOne(T.solicitation, gp, (a: any) => a.args.dealId === DEAL_ID, 'Solicitation')).contractId;

  // Each finalist's SealedBid + FileBid go in ONE transaction (same rule the UI enforces):
  // a bid cannot exist without the room seeing THAT it exists — while the amount stays in
  // the buyer-only SealedBid and only a salted commitment leaves the wallet.
  const bids: { role: string; party: string; pct: string; sealedCid: string; markerCid: string; revealedCid?: string }[] = [];
  for (const b of BOOK) {
    const party = W[b.role].party;
    const markerCid = await act(b.role, `SealedBid+FileBid(${b.role})`, [
      { CreateCommand: { templateId: T.sealedBid, createArguments: { gp, buyer: party, dealId: DEAL_ID, pctOfNav: b.pctOfNav, capacity: b.capacity, salt: saltOf(b.role) } } },
      { ExerciseCommand: { templateId: T.solicitation, contractId: solCid, choice: 'FileBid', choiceArgument: { buyer: party, commitHash: await commitOf(DEAL_ID, party, b.pctOfNav, b.capacity, saltOf(b.role)) } } },
    ], T.bidFiled, gp, (a: any) => a.args.buyer === party && a.args.dealId === DEAL_ID);
    const sealedCid = (await findOne(T.sealedBid, party, (a: any) => a.args.buyer === party && a.args.dealId === DEAL_ID, `SealedBid(${b.role})`)).contractId;
    bids.push({ role: b.role, party, pct: b.pctOfNav, sealedCid, markerCid });
  }

  // wait out the remainder of the bid window (+skew slack) so CloseBidding's
  // now >= deadline assert holds at sequencing time
  const waitMs = bidDeadlineMs + 5_000 - Date.now();
  if (waitMs > 0) { console.log(`  … waiting ${(waitMs / 1000).toFixed(0)}s for the bid window to close`); await new Promise(r => setTimeout(r, waitMs)); }

  const bookPropCid = await act('gp', 'CloseBidding', [{ ExerciseCommand: { templateId: T.solicitation, contractId: solCid, choice: 'CloseBidding', choiceArgument: { markerCids: bids.map(x => x.markerCid) } } }], T.bookProp, gp, (a: any) => a.args.dealId === DEAL_ID);
  const sealedBookCid = await act('lpac', 'AttestSeal', [{ ExerciseCommand: { templateId: T.bookProp, contractId: bookPropCid, choice: 'AttestSeal', choiceArgument: {} } }], T.sealedBook, lpac, (a: any) => a.args.dealId === DEAL_ID);

  // each finalist unseals against its OWN invite (peers never see each other's)
  for (const x of bids) {
    const inviteCid = (await findOne(T.revealInvite, x.party, (a: any) => a.args.buyer === x.party && a.args.dealId === DEAL_ID, `RevealInvite(${x.role})`)).contractId;
    x.revealedCid = await act(x.role, `Reveal(${x.role})`, [{ ExerciseCommand: { templateId: T.sealedBid, contractId: x.sealedCid, choice: 'Reveal', choiceArgument: { inviteCid } } }], T.revealedBid, x.party, (a: any) => a.args.buyer === x.party && a.args.dealId === DEAL_ID);
  }

  // SelectLead DERIVES clearingPct from the lead's revealed bid and mints the gp+lpac
  // certificate — the bare CreateCommand this script used to issue is now impossible.
  const lead = bids.find(x => x.role === 'buyer')!;
  const acCid = await act('gp', 'SelectLead', [{ ExerciseCommand: { templateId: T.sealedBook, contractId: sealedBookCid, choice: 'SelectLead', choiceArgument: { revealedCids: bids.map(x => x.revealedCid), leadCid: lead.revealedCid, justification: null } } }], T.cert, gp, (a: any) => a.args.dealId === DEAL_ID);
  const cert = await findOne(T.cert, gp, (a: any) => a.contractId === acCid, 'AuctionCertificate');
  // THE POINT: nobody typed 0.96 into the certificate — it is the lead's own bid.
  if (Number(cert.args.clearingPct) !== Number(clearingPct)) throw new Error(`cert.clearingPct ${cert.args.clearingPct} != ${clearingPct} — the derived price drifted from the lead bid`);
  if (cert.args.leadBuyer !== buyer || Number(cert.args.bidCount) !== 3 || Number(cert.args.bidLow) !== 0.91 || Number(cert.args.bidHigh) !== 0.96 || cert.args.leadWasHighest !== true) {
    throw new Error(`cert disclosure package wrong: ${JSON.stringify(cert.args)}`);
  }
  console.log(`  cert: clearingPct=${cert.args.clearingPct} (derived) lead=${cert.args.leadBuyer.split('::')[0]} spread=[${cert.args.bidLow}, ${cert.args.bidHigh}] of ${cert.args.bidCount}`);

  // Bidding → LeadSelected: the price reaches the deal ONLY through the certificate.
  await advance('gp', 'ApplyAuctionResult', { certCid: acCid });
  const dealNow = await findOne(T.deal, gp, (a: any) => a.args.cv === CV, 'ContinuationDeal');
  if (Number(dealNow.args.clearingPrice) !== Number(clearingPct)) throw new Error(`deal.clearingPrice ${dealNow.args.clearingPrice} != ${clearingPct} — ApplyAuctionResult must carry the derived price`);
  console.log(`  deal: stage=${dealNow.args.stage} clearingPrice=${dealNow.args.clearingPrice} (from the certificate)`);

  // LPAC consents against a KNOWN lead and price (RecordConsent requires LeadSelected).
  await advance('lpac', 'RecordConsent', {});
  await advance('gp', 'OpenElections', {});

  // ── visible per-role economic decisions: the LPs sign real LPElections ──────
  console.log('\n--- per-role signed economic decisions ---');
  // Two elections that compose: sellNav + rollNav = refNav (Clearing.daml's identity).
  await act('lpExiting', 'LPElection(sell)', [{ CreateCommand: { templateId: T.election, createArguments: { lp, dealId: DEAL_ID, positionNav: exitingNav, rollNav: '0.0', sellNav: exitingNav, disclosureHash: contentHash } } }], T.election, lp, (a: any) => a.args.lp === lp);
  await act('lpRolling', 'LPElection(roll)', [{ CreateCommand: { templateId: T.election, createArguments: { lp: roller, dealId: DEAL_ID, positionNav: rollingNav, rollNav: rollingNav, sellNav: '0.0', disclosureHash: contentHash } } }], T.election, roller, (a: any) => a.args.lp === roller);

  // ── antecedent DAG (lpac signs valuation/fairness/consent; gp signs cert/psa/basis) ──
  console.log('\n--- antecedent DAG + IssuanceBasis ---');
  // The independent VALUER (Kroll) signs the ValuationReport — agent = valuer (≠ gp ≠ lpac);
  // contentHash = the REAL sha256 of the served valuation-report.html (the on-chain anchor).
  const vrCid = await act('valuer', 'ValuationReport', [{ CreateCommand: { templateId: T.valuation, createArguments: { agent: valuer, gp, dealId: DEAL_ID, navLow: '480000000.0', navHigh: '520000000.0', asOfDate: CLOSE_DATE, contentHash: VALUATION_SHA256, lpac } } }], T.valuation, gp, (a: any) => a.args.dealId === DEAL_ID && a.args.gp === gp);
  const foCid = await act('lpac', 'FairnessOpinion', [{ CreateCommand: { templateId: T.opinion, createArguments: { provider: lpac, gp, lpac, dealId: DEAL_ID, fairLow: '0.9', fairHigh: '1.0', opinionDate: CLOSE_DATE, contentHash: FAIRNESS_SHA256 } } }], T.opinion, gp, (a: any) => a.args.dealId === DEAL_ID && a.args.gp === gp);
  // (no AuctionCertificate create here — acCid came out of SelectLead above, which is
  // the ONLY way a certificate can exist now that it is signatory gp+lpac)
  const lcCid = await act('lpac', 'LPACConsent', [{ CreateCommand: { templateId: T.consent, createArguments: { gp, lpac, dealId: DEAL_ID, recusals: [], granted: true } } }], T.consent, gp, (a: any) => a.args.dealId === DEAL_ID && a.args.gp === gp);
  const psaCid = await act('gp', 'PurchaseAgreement', [{ CreateCommand: { templateId: T.psa, createArguments: { oldFund: gp, vehicle: gp, dealId: DEAL_ID, price: psaPrice, refNav, clearingPct, asOfDate: CLOSE_DATE } } }], T.psa, gp, (a: any) => a.args.dealId === DEAL_ID);
  const basisCid = await act('gp', 'IssuanceBasis', [{ CreateCommand: { templateId: T.basis, createArguments: { gp, dealId: DEAL_ID, reconciledNav, clearingPct, psaPrice, reconciliation: 'InRangeOfAll', valuationCids: [vrCid], fairnessCid: foCid, auctionCertCid: acCid, lpacConsentCid: lcCid, psaCid, closeDate: CLOSE_DATE, maxAsOfDays: '120' } } }], T.basis, gp, (a: any) => a.args.dealId === DEAL_ID && a.args.gp === gp);

  // ── allocate 2 legs (gp mints + allocates against ITS OWN factory) ──────────
  console.log('\n--- allocate legs (gp signs) ---');
  const allocateLeg = async (receiver: string, instId: string, amount: string, legId: string, meta_: Record<string, string> = {}): Promise<string> => {
    const holdingCid = await act('gp', `mint ${legId}`, [{ CreateCommand: { templateId: T.holding, createArguments: { admin: gp, owner: gp, instId, amount, locked: false, meta_ } } }], T.holding, gp, (a: any) => a.args.owner === gp && a.args.instId === instId && Number(a.args.amount) === Number(amount));
    // The receiver's SETTLED holding takes meta_ from transferLeg.meta.values (Registry.daml),
    // so carry the provenance meta on the leg too — not only on the pre-settlement mint.
    const spec = { settlement: { executor: gp, settlementRef: { id: legId, cid: null }, requestedAt: NOW, allocateBefore: NOW, settleBefore: NOW, meta: { values: {} } }, transferLegId: legId, transferLeg: { sender: gp, receiver, amount, instrumentId: { admin: gp, id: instId }, meta: { values: meta_ } } };
    return act('gp', `alloc ${legId}`, [{ ExerciseCommand: { templateId: T.allocFactoryIface, contractId: factoryCid, choice: 'AllocationFactory_Allocate', choiceArgument: { expectedAdmin: gp, allocation: spec, requestedAt: NOW, inputHoldingCids: [holdingCid], extraArgs: { context: { values: {} }, meta: { values: {} } } } } }], T.alloc, gp, (a: any) => a.args?.spec?.transferLegId === legId);
  };
  // PROVENANCE: the CV-units mint carries the on-chain link Holding → valuation + issuance basis.
  const mintMeta = { 'continuum/valuation-sha256': VALUATION_SHA256, 'continuum/issuance-basis': basisCid };
  // THREE legs. The two UNIT legs sum to psaPrice (288M + 192M = 480M), which Deal.daml's
  // Close asserts on-ledger — conservation is checked against the deal price, not the NAV.
  const allocUnitCid = await allocateLeg(buyer, UNIT, buyerUnits, 'unit-buyer', mintMeta);
  const allocRollCid = await allocateLeg(roller, UNIT, rollerUnits, 'unit-roller', mintMeta);
  const allocCashCid = await allocateLeg(lp, USDC, cashAmt, 'cash-lp');

  // ── authority via PROPOSE-ACCEPT (each acceptor signs with its OWN key) ─────
  console.log('\n--- authority: propose-accept (single-signer each) ---');
  // ExecDelegation(buyer): gp proposes, buyer accepts
  const edpBuyer = await act('gp', 'ExecDelegProp(buyer)', [{ CreateCommand: { templateId: T.execDelegProp, createArguments: { admin: gp, party: buyer } } }], T.execDelegProp, buyer, (a: any) => a.args.party === buyer);
  const execBuyerCid = await act('buyer', 'EDP_Accept(buyer)', [{ ExerciseCommand: { templateId: T.execDelegProp, contractId: edpBuyer, choice: 'EDP_Accept', choiceArgument: {} } }], T.execDeleg, buyer, (a: any) => a.args.party === buyer);
  // ExecDelegation(lp): gp proposes, lp accepts
  const edpLp = await act('gp', 'ExecDelegProp(lp)', [{ CreateCommand: { templateId: T.execDelegProp, createArguments: { admin: gp, party: lp } } }], T.execDelegProp, lp, (a: any) => a.args.party === lp);
  const execLpCid = await act('lpExiting', 'EDP_Accept(lp)', [{ ExerciseCommand: { templateId: T.execDelegProp, contractId: edpLp, choice: 'EDP_Accept', choiceArgument: {} } }], T.execDeleg, lp, (a: any) => a.args.party === lp);
  // ExecDelegation(roller): gp proposes, the rolling LP accepts — it executes a leg too.
  const edpRoller = await act('gp', 'ExecDelegProp(roller)', [{ CreateCommand: { templateId: T.execDelegProp, createArguments: { admin: gp, party: roller } } }], T.execDelegProp, roller, (a: any) => a.args.party === roller);
  const execRollerCid = await act('lpRolling', 'EDP_Accept(roller)', [{ ExerciseCommand: { templateId: T.execDelegProp, contractId: edpRoller, choice: 'EDP_Accept', choiceArgument: {} } }], T.execDeleg, roller, (a: any) => a.args.party === roller);
  // OldFundInterest(lp): gp offers, lp accepts
  const oiOffer = await act('gp', 'OFI_Offer(lp)', [{ CreateCommand: { templateId: T.interestOffer, createArguments: { oldFund: gp, lp, nav: exitingNav } } }], T.interestOffer, lp, (a: any) => a.args.lp === lp);
  const interestLpCid = await act('lpExiting', 'OFI_Accept(lp)', [{ ExerciseCommand: { templateId: T.interestOffer, contractId: oiOffer, choice: 'OFI_Accept', choiceArgument: {} } }], T.interest, lp, (a: any) => a.args.lp === lp);
  // OldFundInterest(roller): the roller holds an old-fund position too — rolling out of the
  // old fund is still LEAVING the old fund, so this burns in the same atomic Close.
  const oiOfferRoller = await act('gp', 'OFI_Offer(roller)', [{ CreateCommand: { templateId: T.interestOffer, createArguments: { oldFund: gp, lp: roller, nav: rollingNav } } }], T.interestOffer, roller, (a: any) => a.args.lp === roller);
  const interestRollerCid = await act('lpRolling', 'OFI_Accept(roller)', [{ ExerciseCommand: { templateId: T.interestOffer, contractId: oiOfferRoller, choice: 'OFI_Accept', choiceArgument: {} } }], T.interest, roller, (a: any) => a.args.lp === roller);
  // AcceptedParticipation: lp proposes DealParticipation, gp accepts
  const dealPart = await act('lpExiting', 'DealParticipation', [{ CreateCommand: { templateId: T.dealPart, createArguments: { gp, lp } } }], T.dealPart, gp, (a: any) => a.args.lp === lp);
  const accLpCid = await act('gp', 'Accept participation', [{ ExerciseCommand: { templateId: T.dealPart, contractId: dealPart, choice: 'Accept', choiceArgument: {} } }], T.accPart, gp, (a: any) => a.args.lp === lp);
  const dealPartRoller = await act('lpRolling', 'DealParticipation(roller)', [{ CreateCommand: { templateId: T.dealPart, createArguments: { gp, lp: roller } } }], T.dealPart, gp, (a: any) => a.args.lp === roller);
  const accRollerCid = await act('gp', 'Accept participation(roller)', [{ ExerciseCommand: { templateId: T.dealPart, contractId: dealPartRoller, choice: 'Accept', choiceArgument: {} } }], T.accPart, gp, (a: any) => a.args.lp === roller);

  // ── balances before ─────────────────────────────────────────────────────────
  const bal = async (owner: string, instId: string) => (await reads.activeContracts(gp, { templateId: 'Registry:RegistryHolding' })).filter(a => a.args.owner === owner && a.args.instId === instId).reduce((s, a) => s + Number(a.args.amount), 0);
  const buyerUnitsBefore = await bal(buyer, UNIT), lpCashBefore = await bal(lp, USDC), rollerUnitsBefore = await bal(roller, UNIT);
  const receiptsBefore = new Set((await reads.activeContracts(gp, { templateId: 'Continuum.Deal:SettlementReceipt' })).map(a => a.contractId));

  // ── THE ATOMIC CLOSE — gp signs alone, consuming all pre-signed authority ────
  // Three legs (buyer units, rolled units, seller cash) and TWO burns — both LPs leave the
  // old fund. One transaction: either every seat settles or none does.
  console.log('\n--- Deal.Close (gp signs alone; one atomic tx) ---');
  const closeArg = {
    basisCid,
    legExecs: [
      { _1: execBuyerCid, _2: allocUnitCid },
      { _1: execRollerCid, _2: allocRollCid },
      { _1: execLpCid, _2: allocCashCid },
    ],
    burns: [
      { _1: accLpCid, _2: interestLpCid },
      { _1: accRollerCid, _2: interestRollerCid },
    ],
    fairnessHash,
  };
  const closeRes = await wallet.submitSigned(W.gp.party, W.gp.key, W.gp.fp, [{ ExerciseCommand: { templateId: T.deal, contractId: dealCid, choice: 'Close', choiceArgument: closeArg } }]);
  console.log(`  >>> CLOSE updateId = ${closeRes.updateId ?? '(async — polling)'}`);

  // ── assert ──────────────────────────────────────────────────────────────────
  let receiptCid = '', tries = 0;
  while (!receiptCid && tries++ < 12) {
    const rs = (await reads.activeContracts(gp, { templateId: 'Continuum.Deal:SettlementReceipt' })).filter(a => !receiptsBefore.has(a.contractId) && a.args.dealId === CV);
    if (rs.length) receiptCid = rs[0].contractId; else await new Promise(r => setTimeout(r, 700));
  }
  const buyerUnitsAfter = await bal(buyer, UNIT), lpCashAfter = await bal(lp, USDC), rollerUnitsAfter = await bal(roller, UNIT);
  // BOTH old-fund interests must be gone — the roller left the old fund too.
  const liveInterests = (await reads.activeContracts(gp, { templateId: 'Participation:OldFundInterest' })).map(a => a.contractId);
  const interestsLeft = liveInterests.filter(cid => cid === interestLpCid || cid === interestRollerCid).length;

  // PROVENANCE proof: the buyer's settled CV-units holding carries the valuation link in meta_.
  const buyerUnitHolding = (await reads.activeContracts(gp, { templateId: 'Registry:RegistryHolding' }))
    .filter(a => a.args.owner === buyer && a.args.instId === UNIT).slice(-1)[0];
  const mintedMeta = buyerUnitHolding?.args?.meta_ ?? {};

  console.log('\n=== RESULT ===');
  console.log(`Close updateId    : ${closeRes.updateId}`);
  console.log(`SettlementReceipt : ${receiptCid || 'NOT FOUND'}`);
  console.log(`buyer CV units    : ${buyerUnitsBefore} → ${buyerUnitsAfter} (Δ ${buyerUnitsAfter - buyerUnitsBefore})  [expect +${buyerUnits}]`);
  console.log(`roller CV units   : ${rollerUnitsBefore} → ${rollerUnitsAfter} (Δ ${rollerUnitsAfter - rollerUnitsBefore})  [expect +${rollerUnits}]`);
  console.log(`lp   USDC         : ${lpCashBefore} → ${lpCashAfter} (Δ ${lpCashAfter - lpCashBefore})  [expect +${cashAmt}]`);
  console.log(`OldFundInterests  : ${interestsLeft === 0 ? 'BOTH BURNED' : `${interestsLeft} STILL PRESENT`}`);
  console.log(`units issued      : ${(buyerUnitsAfter - buyerUnitsBefore) + (rollerUnitsAfter - rollerUnitsBefore)} (must equal psaPrice ${psaPrice} — Close asserts this on-ledger)`);
  console.log(`ValuationReport   : signed by VALUER ${valuer.split('::')[0]} · contentHash ${VALUATION_SHA256.slice(0, 12)}…`);
  console.log(`mint meta_        : ${JSON.stringify(mintedMeta)}`);
  const metaOk = mintedMeta['continuum/valuation-sha256'] === VALUATION_SHA256 && !!mintedMeta['continuum/issuance-basis'];
  const unitsIssued = (buyerUnitsAfter - buyerUnitsBefore) + (rollerUnitsAfter - rollerUnitsBefore);
  const ok = receiptCid
    && (buyerUnitsAfter - buyerUnitsBefore === Number(buyerUnits))
    && (rollerUnitsAfter - rollerUnitsBefore === Number(rollerUnits))
    && (lpCashAfter - lpCashBefore === Number(cashAmt))
    && unitsIssued === Number(psaPrice) // the conservation identity Close asserts on-ledger
    && interestsLeft === 0
    && metaOk;
  if (!ok) throw new Error(`atomic movement assertion FAILED (metaOk=${metaOk}, unitsIssued=${unitsIssued})`);
  console.log('\n✅ FULL WALLET CLOSE PROVEN: every authority signed by its own party key; three legs +');
  console.log('   two burns in ONE atomic updateId; units issued == PSA price; every seat paid what');
  console.log('   its screen promised (the cap table composes: 300M sells + 200M rolls = 500M NAV).');
}
main().catch(e => { console.error('\n❌ FAILED:', e?.message ?? e); process.exit(1); });
