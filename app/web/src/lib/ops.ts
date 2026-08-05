// UI-action -> JsCommand builders (Stream B seam).
// Field names are reconciled against the real Daml templates in
// continuum-daml/contracts/daml/Continuum/{Deal,Auction,Election}.daml.
const PKG = '#continuum-contracts';

type CreateCmd = { CreateCommand: { templateId: string; createArguments: Record<string, unknown> } };
type ExerciseCmd = { ExerciseCommand: { templateId: string; contractId: string; choice: string; choiceArgument: Record<string, unknown> } };

// Continuum.Deal:ContinuationDeal — with gp, vehicle, oldFund, lpac, regulator,
// room, fund, cv, asset, refNav, electionDeadline, clearingPrice, gpCommitment,
// carryCrystallized, stage (Deal.daml:16-31).
export const createDeal = (a: {
  gp: string;
  vehicle: string;
  room: string[];
  fund: string;
  cv: string;
  /** The join key every antecedent carries. Distinct from `cv`, the display name. */
  dealId: string;
  asset: string;
  refNav: string;
  deadline: string;
}): CreateCmd => ({
  CreateCommand: {
    templateId: `${PKG}:Continuum.Deal:ContinuationDeal`,
    createArguments: {
      gp: a.gp,
      vehicle: a.vehicle,
      oldFund: a.gp,
      lpac: a.gp,
      regulator: a.gp,
      room: a.room,
      fund: a.fund,
      cv: a.cv,
      dealId: a.dealId,
      asset: a.asset,
      refNav: a.refNav,
      electionDeadline: a.deadline,
      clearingPrice: null,
      gpCommitment: '0.0',
      carryCrystallized: '0.0',
      stage: 'Setup',
    },
  },
});

// Continuum.Auction:SealedBid — with gp, buyer, dealId, pctOfNav, capacity
// (Auction.daml:6-12). NOTE: the plan's sample used `price`/omitted `gp`; the
// real template has neither a `price` field (it's `pctOfNav`, a 0–1 NAV
// fraction) nor is `gp` optional. `gp` is REQUIRED here: the Daml
// `ensure buyer /= gp` self-dealing guard needs a real, distinct GP party, so
// a default would silently defeat it and produce an invalid Party.
// `salt` binds this bid to the commitment filed via FileBid; without a matching salt
// the bid cannot be revealed later (Auction.daml commitOf/Reveal).
export const sealedBid = (a: {
  gp: string;
  buyer: string;
  deal: string;
  pctOfNav: string;
  capacity: string;
  salt: string;
}): CreateCmd => ({
  CreateCommand: {
    templateId: `${PKG}:Continuum.Auction:SealedBid`,
    createArguments: {
      gp: a.gp,
      buyer: a.buyer,
      dealId: a.deal,
      pctOfNav: a.pctOfNav,
      capacity: a.capacity,
      salt: a.salt,
    },
  },
});

// Continuum.Election:LPElection — with lp, dealId, positionNav, rollNav,
// sellNav, disclosureHash (Election.daml:6-12). NOTE: the plan's sample
// assumed a `choice: 'Roll'|'Sell'` enum and a `consentedHash` field; the
// real template has neither — it instead splits the position into
// rollNav/sellNav Decimals (with `rollNav + sellNav == positionNav`) and
// names the hash field `disclosureHash`. Rebuilt the builder signature to
// match.
export const election = (a: {
  lp: string;
  deal: string;
  positionNav: string;
  rollNav: string;
  sellNav: string;
  disclosureHash: string;
}): CreateCmd => ({
  CreateCommand: {
    templateId: `${PKG}:Continuum.Election:LPElection`,
    createArguments: {
      lp: a.lp,
      dealId: a.deal,
      positionNav: a.positionNav,
      rollNav: a.rollNav,
      sellNav: a.sellNav,
      disclosureHash: a.disclosureHash,
    },
  },
});

// Continuum.Deal:ContinuationDeal.RecordConsent — no choice args (Deal.daml:43-46).
// Moves the deal to the Consented stage; OpenElections is gated on stage==Consented,
// so this must be exercised before elections can open. Consuming → returns a new cid.
export const recordConsent = (dealCid: string): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Deal:ContinuationDeal`,
    contractId: dealCid,
    choice: 'RecordConsent',
    choiceArgument: {},
  },
});

// SetClearing is GONE. There is deliberately no builder that puts a price on the
// deal: the clearing price is READ off the winning bid inside SealedBook.SelectLead
// and reaches the deal only via ApplyAuctionResult below. If you find yourself
// wanting to add one back, the auction has stopped being real.

// Continuum.Deal:ContinuationDeal.OpenBidding — Setup -> Bidding, and creates the
// Solicitation carrying the GP's competition commitment (deadline + minimum book),
// fixed before it can see a single bid.
export const openBidding = (dealCid: string, a: {
  bidDeadline: string;
  /** After this, a finalist that still has not revealed can be excluded from the book. */
  revealDeadline: string;
  finalists: string[];
  minBids: number;
}): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Deal:ContinuationDeal`,
    contractId: dealCid,
    choice: 'OpenBidding',
    choiceArgument: {
      bidDeadline: a.bidDeadline,
      revealDeadline: a.revealDeadline,
      finalists: a.finalists,
      minBids: a.minBids,
    },
  },
});

// Continuum.Auction:Solicitation.FileBid — nonconsuming; files the contentless
// marker plus a salted commitment. Submit this in the SAME transaction as the
// SealedBid create, so a bid can never exist without its marker.
export const fileBid = (solicitationCid: string, a: {
  buyer: string;
  commitHash: string;
}): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:Solicitation`,
    contractId: solicitationCid,
    choice: 'FileBid',
    choiceArgument: { buyer: a.buyer, commitHash: a.commitHash },
  },
});

// Continuum.Auction:Solicitation.CloseBidding — gp seals the window (only once the
// deadline has passed) and proposes the roster to the LPAC.
export const closeBidding = (solicitationCid: string, markerCids: string[]): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:Solicitation`,
    contractId: solicitationCid,
    choice: 'CloseBidding',
    choiceArgument: { markerCids },
  },
});

// Continuum.Auction:BookSealProposal.AttestSeal — the LPAC signs that the roster is
// the WHOLE book, which is what makes the certificate unforgeable and the recusal
// gate un-prunable. Its client must compare the roster against its own ACS first.
export const attestSeal = (proposalCid: string): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:BookSealProposal`,
    contractId: proposalCid,
    choice: 'AttestSeal',
    choiceArgument: {},
  },
});

// Continuum.Auction:SealedBid.Reveal — consuming; unseals against the buyer's own
// invite and proves the content matches the pre-deadline commitment.
export const revealBid = (bidCid: string, inviteCid: string): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:SealedBid`,
    contractId: bidCid,
    choice: 'Reveal',
    choiceArgument: { inviteCid },
  },
});

// Continuum.Auction:SealedBook.SelectLead — the GP nominates a lead from the
// revealed book. Note there is no price argument: clearingPct is taken from the
// nominated bid. A lead that is not the highest requires a justification.
export const selectLead = (bookCid: string, a: {
  revealedCids: string[];
  leadCid: string;
  justification: string | null;
}): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:SealedBook`,
    contractId: bookCid,
    choice: 'SelectLead',
    choiceArgument: {
      revealedCids: a.revealedCids,
      leadCid: a.leadCid,
      justification: a.justification === '' ? null : a.justification,
    },
  },
});

// Continuum.Deal:ContinuationDeal.ApplyAuctionResult — carries the derived price
// from the certificate onto the deal (Bidding -> LeadSelected).
//
// This is a SEPARATE submit from SelectLead, not the same command list: the cert id
// is produced BY SelectLead and a JSON-API command list cannot forward-reference a
// contract it is still creating. So the two steps are not atomic, and a failure
// between them leaves a certificate with the deal still in Bidding — recoverable by
// exercising this choice on its own (the Advisor screen exposes a retry for exactly
// that). Nothing unsafe can happen in the gap: the price is already fixed in the
// certificate, and only this choice can move it onto the deal.
export const applyAuctionResult = (dealCid: string, certCid: string): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Deal:ContinuationDeal`,
    contractId: dealCid,
    choice: 'ApplyAuctionResult',
    choiceArgument: { certCid },
  },
});

// Continuum.Auction:AllocationTicket.Allocate — spends the one-shot allocation
// right. Every fill is priced off the certificate's single clearingPct (syndicate
// MFN); who is included stays the GP's call but is recorded.
export const allocate = (ticketCid: string, a: {
  certCid: string;
  revealedCids: string[];
  included: string[];
  sellNav: string;
  exclusionNote: string | null;
}): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Auction:AllocationTicket`,
    contractId: ticketCid,
    choice: 'Allocate',
    choiceArgument: {
      certCid: a.certCid,
      revealedCids: a.revealedCids,
      included: a.included,
      sellNav: a.sellNav,
      exclusionNote: a.exclusionNote === '' ? null : a.exclusionNote,
    },
  },
});

// Continuum.Deal:ContinuationDeal.OpenElections — no choice args (Deal.daml:57-61).
export const openElections = (dealCid: string): ExerciseCmd => ({
  ExerciseCommand: {
    templateId: `${PKG}:Continuum.Deal:ContinuationDeal`,
    contractId: dealCid,
    choice: 'OpenElections',
    choiceArgument: {},
  },
});
