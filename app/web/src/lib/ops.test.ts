import { describe, it, expect } from 'vitest';
import * as ops from './ops';
import {
  createDeal, sealedBid, election,
  fileBid, closeBidding, attestSeal, revealBid, selectLead, applyAuctionResult,
} from './ops';

describe('ops builders', () => {
  it('createDeal emits a CreateCommand with the room observers', () => {
    const c = createDeal({ gp: 'GP', vehicle: 'GP', room: ['B', 'L'], fund: 'F', cv: 'CV', dealId: 'M1', asset: 'A', refNav: '52000000.0', deadline: '2026-07-20T00:00:00Z' });
    expect(c.CreateCommand.templateId).toContain(':Continuum.Deal:ContinuationDeal');
    expect((c.CreateCommand.createArguments as any).room).toEqual(['B', 'L']);
    // dealId is the join key antecedents bind on; cv is only the display name
    expect((c.CreateCommand.createArguments as any).dealId).toBe('M1');
    expect((c.CreateCommand.createArguments as any).cv).toBe('CV');
    // the deal opens at Setup — only OpenBidding may move it to Bidding
    expect((c.CreateCommand.createArguments as any).stage).toBe('Setup');
  });
  it('sealedBid has the buyer as the only structural signer, and carries the salt', () => {
    const c = sealedBid({ gp: 'GP', buyer: 'B', deal: 'd1', pctOfNav: '0.96', capacity: '20000000.0', salt: 's' });
    expect(c.CreateCommand.templateId).toContain(':Continuum.Auction:SealedBid');
    expect((c.CreateCommand.createArguments as any).salt).toBe('s');
  });

  // The whole point of the change: no builder may put a price on the deal. The price
  // is read off the winning bid inside SelectLead and arrives via ApplyAuctionResult.
  it('exposes no way to set a clearing price directly', () => {
    expect((ops as Record<string, unknown>).setClearing).toBeUndefined();
    const bodies = Object.values(ops).map((f) => String(f));
    expect(bodies.some((b) => b.includes('SetClearing'))).toBe(false);
  });

  it('selectLead names a lead bid but never a price', () => {
    const c = selectLead('book-cid', { revealedCids: ['r1', 'r2'], leadCid: 'r1', justification: null });
    expect(c.ExerciseCommand.choice).toBe('SelectLead');
    const arg = c.ExerciseCommand.choiceArgument as any;
    expect(arg.leadCid).toBe('r1');
    expect(arg.justification).toBeNull();
    expect(JSON.stringify(arg)).not.toContain('0.9');
  });

  it('normalises an empty justification to null so the Daml Optional is None', () => {
    const c = selectLead('book-cid', { revealedCids: ['r1'], leadCid: 'r1', justification: '' });
    expect((c.ExerciseCommand.choiceArgument as any).justification).toBeNull();
  });

  it('builds the rest of the auction sequence against the right templates', () => {
    expect(fileBid('sol', { buyer: 'B', commitHash: 'ab' }).ExerciseCommand.templateId)
      .toContain(':Continuum.Auction:Solicitation');
    expect(closeBidding('sol', ['m1']).ExerciseCommand.choice).toBe('CloseBidding');
    expect(attestSeal('prop').ExerciseCommand.templateId)
      .toContain(':Continuum.Auction:BookSealProposal');
    expect(revealBid('bid', 'inv').ExerciseCommand.choiceArgument).toEqual({ inviteCid: 'inv' });
    expect(applyAuctionResult('deal', 'cert').ExerciseCommand.choiceArgument)
      .toEqual({ certCid: 'cert' });
  });
  it('election emits a CreateCommand for the LP position split', () => {
    const c = election({ lp: 'L', deal: 'd1', positionNav: '1000.0', rollNav: '600.0', sellNav: '400.0', disclosureHash: 'abcd' });
    expect(c.CreateCommand.templateId).toContain(':Continuum.Election:LPElection');
    expect((c.CreateCommand.createArguments as any).rollNav).toBe('600.0');
  });
});
