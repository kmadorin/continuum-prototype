// app/scripts/lifecycle-check.ts — headless end-to-end smoke test.
// run: node --env-file=.env node_modules/.bin/tsx scripts/lifecycle-check.ts
//
// Drives one ContinuationDeal from creation "up to elections" against the REAL
// Canton 5N devnet, through the running reverse-proxy, using the SAME command
// builders the React UI uses (app/web/src/lib/ops.ts). This proves the wiring +
// field names are correct end-to-end before the browser demo run. It does NOT
// attempt the atomic Close (that's close-minimal.ts / Task 2).
//
// Stage choices (OpenBidding/ApplyAuctionResult/RecordConsent/OpenElections) are
// CONSUMING — each archives the deal and returns a new cid — so we re-query the ACS
// for the successor (filtered by our unique cv) after every transition.
//
// The price is NOT set here: SetClearing no longer exists. The deal is priced only by
// ApplyAuctionResult carrying an AuctionCertificate, and that certificate can only be
// produced by SelectLead reading a buyer-signed bid. This script therefore runs a real
// (single-finalist) auction to get a price onto the deal.
import { readFileSync } from 'node:fs';
import { HttpLedgerClient } from '../ledger-client/src/client';
import {
  createDeal, sealedBid, openBidding, fileBid, closeBidding, attestSeal, revealBid,
  selectLead, applyAuctionResult, recordConsent, openElections, election,
} from '../web/src/lib/ops';
import { commitOf, newSalt } from '../web/src/lib/auctionHash';

const BASE = 'http://localhost:8788';
const c = new HttpLedgerClient(BASE);
const registry = JSON.parse(readFileSync(new URL('../party-registry.json', import.meta.url), 'utf8'));
const P = registry.parties as Record<string, string>;

// unique per-run cv so we can find OUR deal among any stale devnet contracts
const CV = `Meridian CV I ${Date.now()}`;
const DEAL_ID = `M1-${Date.now()}`;
const DEAL_DEFAULTS = {
  fund: 'Meridian Growth Fund III',
  cv: CV,
  dealId: DEAL_ID,
  asset: 'Project Atlas',
  refNav: '52000000.0',
  deadline: '2026-08-15T00:00:00Z',
};

function assertUpdate(label: string, res: { updateId?: string }) {
  const id = res?.updateId;
  if (!id || !id.startsWith('1220')) throw new Error(`${label}: expected a real updateId (1220…), got ${JSON.stringify(res)}`);
  console.log(`  ✅ ${label.padEnd(16)} updateId=${id}`);
}

async function findDeal(party: string): Promise<{ contractId: string; args: Record<string, unknown> }> {
  const deals = await c.activeContracts(party, { templateId: 'ContinuationDeal' });
  const mine = deals.filter((d) => d.args.cv === CV);
  const hit = mine[mine.length - 1];
  if (!hit) throw new Error(`no ContinuationDeal with cv="${CV}" visible to ${party}`);
  return hit;
}

/** First active contract of a template visible to `party`. */
async function findOne(party: string, template: string): Promise<{ contractId: string; args: Record<string, unknown> }> {
  const cs = await c.activeContracts(party, { templateId: template });
  const hit = cs[cs.length - 1];
  if (!hit) throw new Error(`no ${template} visible to ${party}`);
  return hit;
}

async function main() {
  const gp = P.gp, buyer = P.buyer, lp = P.lp;
  const room = [P.buyer, P.buyer2, P.lp, P.lp2, P.lpac];

  console.log(`\nLifecycle check on devnet — cv="${CV}"\n`);

  // 1. GP opens the closing room (ContinuationDeal, stage=Bidding)
  assertUpdate('createDeal', await c.submit({
    commandId: `lc-deal-${Date.now()}`,
    actAs: [gp],
    commands: [createDeal({ gp, vehicle: P.vehicle, room, ...DEAL_DEFAULTS })],
  }));
  let deal = await findDeal(gp);
  console.log(`     deal cid ${deal.contractId} stage=${deal.args.stage}`);

  // 2. GP opens the bidding window. minBids=1: this is a wiring smoke test, not a
  //    competitive-process demo (close-wallets.ts runs the real three-finalist book).
  //    The deadline is a few seconds out because CloseBidding refuses to seal early.
  const bidDeadline = new Date(Date.now() + 5000).toISOString();
  assertUpdate('openBidding', await c.submit({
    commandId: `lc-open-bidding-${Date.now()}`,
    actAs: [gp],
    commands: [openBidding(deal.contractId, {
      bidDeadline,
      revealDeadline: new Date(Date.now() + 600_000).toISOString(),
      finalists: [buyer], minBids: 1,
    })],
  }));
  deal = await findDeal(gp);
  const solicitation = await findOne(gp, 'Solicitation');

  // 3. Buyer seals a bid and files its commitment — ONE transaction, so a bid can
  //    never exist without the marker the reveal path depends on.
  const salt = newSalt();
  const pctOfNav = '0.96', capacity = '20000000.0';
  assertUpdate('sealedBid', await c.submit({
    commandId: `lc-bid-${Date.now()}`,
    actAs: [buyer],
    commands: [
      sealedBid({ gp, buyer, deal: DEAL_ID, pctOfNav, capacity, salt }),
      fileBid(solicitation.contractId, {
        buyer,
        commitHash: await commitOf(DEAL_ID, buyer, pctOfNav, capacity, salt),
      }),
    ],
  }));

  // 4. Seal the book once the window has actually closed.
  await new Promise((r) => setTimeout(r, 6000));
  const marker = await findOne(gp, 'BidFiled');
  assertUpdate('closeBidding', await c.submit({
    commandId: `lc-close-bidding-${Date.now()}`,
    actAs: [gp],
    commands: [closeBidding(solicitation.contractId, [marker.contractId])],
  }));

  // 5. The LPAC attests the roster is the WHOLE book — this is what makes the
  //    certificate unforgeable downstream.
  const proposal = await findOne(P.lpac, 'BookSealProposal');
  assertUpdate('attestSeal', await c.submit({
    commandId: `lc-attest-${Date.now()}`,
    actAs: [P.lpac],
    commands: [attestSeal(proposal.contractId)],
  }));

  // 6. Buyer reveals against its own invite; the ledger checks the content against
  //    the commitment filed before the deadline.
  const invite = await findOne(buyer, 'RevealInvite');
  const bid = await findOne(buyer, 'SealedBid');
  assertUpdate('reveal', await c.submit({
    commandId: `lc-reveal-${Date.now()}`,
    actAs: [buyer],
    commands: [revealBid(bid.contractId, invite.contractId)],
  }));

  // 7. GP selects the lead. Note there is no price argument anywhere.
  const book = await findOne(gp, 'SealedBook');
  const revealed = await findOne(gp, 'RevealedBid');
  assertUpdate('selectLead', await c.submit({
    commandId: `lc-select-${Date.now()}`,
    actAs: [gp],
    commands: [selectLead(book.contractId, {
      revealedCids: [revealed.contractId],
      leadCid: revealed.contractId,
      justification: null,
    })],
  }));

  // 8. Carry the DERIVED price onto the deal.
  const cert = await findOne(gp, 'AuctionCertificate');
  assertUpdate('applyAuctionResult', await c.submit({
    commandId: `lc-apply-${Date.now()}`,
    actAs: [gp],
    commands: [applyAuctionResult(deal.contractId, cert.contractId)],
  }));
  deal = await findDeal(gp);
  const derived = JSON.stringify(deal.args.clearingPrice);
  console.log(`     price DERIVED from the winning bid: clearingPrice=${derived}`);
  if (!derived.includes(pctOfNav)) {
    throw new Error(`expected the deal to be priced at the winning bid ${pctOfNav}, got ${derived}`);
  }

  // 9. The LPAC records consent — now gated on LeadSelected, so it is consenting to
  //    a known lead at a known price. lpac-controlled, not gp.
  assertUpdate('recordConsent', await c.submit({
    commandId: `lc-consent-${Date.now()}`,
    actAs: [P.lpac],
    commands: [recordConsent(deal.contractId)],
  }));
  deal = await findDeal(gp);
  console.log(`     after RecordConsent: cid ${deal.contractId} stage=${deal.args.stage}`);

  // 10. GP opens the election window (needs Consented + a clearing price)
  assertUpdate('openElections', await c.submit({
    commandId: `lc-open-${Date.now()}`,
    actAs: [gp],
    commands: [openElections(deal.contractId)],
  }));
  deal = await findDeal(gp);
  console.log(`     after OpenElections: cid ${deal.contractId} stage=${deal.args.stage}`);

  // 4. Exiting LP files an election (sell full position — peer-blind, sole signatory lp)
  assertUpdate('election(LP)', await c.submit({
    commandId: `lc-elect-${Date.now()}`,
    actAs: [lp],
    commands: [election({ lp, deal: CV, positionNav: '10000000.0', rollNav: '0.0', sellNav: '10000000.0', disclosureHash: 'demo-disclosure-hash' })],
  }));

  console.log(`\n✅ Full lifecycle up to elections is GREEN on devnet (stage=${deal.args.stage}).\n`);
}

main().catch((e) => { console.error('\n❌ lifecycle-check FAILED:\n', e); process.exit(1); });
