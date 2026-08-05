import type { LedgerClient, SubmitReq, ActiveContract } from '../../../ledger-client/src/types';

type Stored = ActiveContract & { stakeholders: string[] };

export class MockLedgerClient implements LedgerClient {
  private store: Stored[] = [];
  private seq = 0;

  async ledgerEnd(): Promise<{ offset: number }> {
    return { offset: this.store.length };
  }

  async submit(cmd: SubmitReq): Promise<{ updateId: string; completionOffset: number }> {
    for (const c of cmd.commands) {
      if ('CreateCommand' in c) {
        const a = c.CreateCommand.createArguments as Record<string, unknown>;
        const observers = this.observersFor(c.CreateCommand.templateId, a);
        this.store.push({
          contractId: `mock-${++this.seq}`,
          templateId: c.CreateCommand.templateId,
          args: a,
          stakeholders: [...new Set([...cmd.actAs, ...observers])],
        });
      }
      else {
        // ExerciseCommand: apply the small set of choices the UI actually
        // issues so a live activeContracts() read reflects the new stage /
        // price / projection. Any other choice is a no-op — must not throw.
        // This mirrors the real Daml just enough for the demo; the actual
        // assertions/gating live on the ledger (Continuum/Auction.daml,
        // Continuum/Deal.daml). SetClearing is retired there, so it is a
        // no-op here too.
        const { contractId, choice, choiceArgument } = c.ExerciseCommand;
        const item = this.store.find((s) => s.contractId === contractId);
        if (item) {
          const a = choiceArgument as Record<string, unknown>;
          const args = item.args as Record<string, unknown>;
          const drop = (s: Stored) => this.store.splice(this.store.indexOf(s), 1);
          const mint = (tpl: string, created: Record<string, unknown>) => {
            const templateId = item.templateId.replace(/[^:]+$/, tpl);
            this.store.push({
              contractId: `mock-${++this.seq}`,
              templateId,
              args: created,
              stakeholders: [...new Set([...cmd.actAs, ...this.observersFor(templateId, created)])],
            });
          };
          if (choice === 'OpenElections') {
            item.args = { ...args, stage: 'Electing' };
          } else if (choice === 'ApplyAuctionResult') {
            const cert = this.store.find((s) => s.contractId === a.certCid);
            item.args = { ...args, stage: 'LeadSelected', clearingPrice: cert?.args.clearingPct ?? args.clearingPrice };
          } else if (choice === 'CloseBidding') {
            // Solicitation → BookSealProposal (roster read off the filed markers)
            drop(item);
            const roster = ((a.markerCids as string[] | undefined) ?? [])
              .map((cid) => this.store.find((s) => s.contractId === cid))
              .filter((m): m is Stored => !!m)
              .map((m) => ({ _1: m.args.buyer, _2: m.args.commitHash }));
            mint('BookSealProposal', { gp: args.gp, lpac: args.lpac, dealId: args.dealId, sealedRoster: roster });
          } else if (choice === 'AttestSeal') {
            // BookSealProposal → SealedBook + one RevealInvite per roster entry
            drop(item);
            mint('SealedBook', { gp: args.gp, lpac: args.lpac, dealId: args.dealId, sealedRoster: args.sealedRoster });
            for (const r of (args.sealedRoster as Array<{ _1: string; _2: string }> | undefined) ?? []) {
              mint('RevealInvite', { gp: args.gp, lpac: args.lpac, dealId: args.dealId, buyer: r._1, commitHash: r._2 });
            }
          } else if (choice === 'Reveal') {
            // SealedBid (buyer-only) → RevealedBid (buyer + gp; NOT the lpac)
            drop(item);
            mint('RevealedBid', { gp: args.gp, buyer: args.buyer, dealId: args.dealId, pctOfNav: args.pctOfNav, capacity: args.capacity });
          } else if (choice === 'SelectLead') {
            // SealedBook → AuctionCertificate; the price is READ off the lead bid
            drop(item);
            const lead = this.store.find((s) => s.contractId === a.leadCid);
            mint('AuctionCertificate', {
              gp: args.gp, lpac: args.lpac, dealId: args.dealId,
              clearingPct: lead?.args.pctOfNav, leadBuyer: lead?.args.buyer,
            });
          }
        }
      }
    }
    return { updateId: `u-${++this.seq}`, completionOffset: this.store.length };
  }

  async activeContracts(
    party: string,
    opts: { templateId?: string; includeBlob?: boolean } = {}
  ): Promise<ActiveContract[]> {
    return this.store
      .filter((c) => c.stakeholders.includes(party))
      .filter((c) => !opts.templateId || c.templateId.endsWith(opts.templateId))
      .map(({ stakeholders, ...c }) => c);
  }

  async fetchDisclosed(_party: string, contractId: string) {
    const c = this.store.find((s) => s.contractId === contractId)!;
    return { contractId, createdEventBlob: 'mock-blob', templateId: c.templateId, synchronizerId: 'mock' };
  }

  private observersFor(tpl: string, a: Record<string, unknown>): string[] {
    const ps = (...xs: unknown[]) => xs.flat().filter((x): x is string => typeof x === 'string');
    if (tpl.endsWith('SealedBid') || tpl.endsWith('LPElection')) return []; // peer-blind
    if (tpl.endsWith('RevealedBid')) return ps(a.gp); // the GP only — never the lpac
    if (tpl.endsWith('AuctionCertificate')) return ps(a.gp, a.lpac);
    if (tpl.endsWith('BuyerAllocation')) return ps(a.buyer, a.gp, a.lpac);
    if (tpl.endsWith('RevealInvite')) return ps(a.buyer, a.gp, a.lpac); // a buyer sees only its own
    if (tpl.endsWith('Solicitation')) return ps(a.gp, a.lpac, a.finalists);
    if (tpl.endsWith('BidFiled')) return ps(a.gp, a.lpac); // contentless marker
    if (tpl.endsWith('BookSealProposal') || tpl.endsWith('SealedBook') || tpl.endsWith('AllocationTicket'))
      return ps(a.gp, a.lpac);
    if (tpl.endsWith('ContinuationDeal')) {
      const room = (a.room as string[] | undefined) ?? [];
      const owner = a.owner ? [a.owner as string] : [];
      return [...room, ...owner];
    }
    return a.owner ? [a.owner as string] : [];
  }
}
