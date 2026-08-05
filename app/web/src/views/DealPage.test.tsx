// Deal Page tests: the lifecycle derivation maps on-ledger deal state to the six
// stepper stages, and the shared page renders its fund header, KPI row, and tabs for
// a signed-in role with empty ACS reads (the pristine "no deal yet" state).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { SessionProvider } from '../state/WalletSession';
import { reads } from '../lib/useLedger';
import { installBackend } from '../test/mockBackend';
import { acsRow, mockAcs } from '../test/acs';
import DealPage, { deriveStages } from './DealPage';

const deal = (args: Record<string, unknown>): ActiveContract => ({ contractId: 'd1', templateId: 't', args });
const stateOf = (stages: ReturnType<typeof deriveStages>) =>
  Object.fromEntries(stages.map((s) => [s.label, s.state]));

describe('deriveStages', () => {
  it('Valuation leads, the Auction derives the price, and LPAC Consent follows lead selection', () => {
    const stages = deriveStages(null, false, false);
    expect(stages[0].label).toBe('Valuation');
    expect(stages[1].label).toBe('Auction');
    expect(stages[2].label).toBe('LPAC Consent');
  });

  it('no deal → Valuation active, everything else future', () => {
    const s = stateOf(deriveStages(null, false, false));
    expect(s.Valuation).toBe('active');
    expect(s.Auction).toBe('future');
    expect(s.Close).toBe('future');
  });

  it('valuation anchored, no clearing yet → Auction active (price still being derived)', () => {
    const s = stateOf(deriveStages(deal({ cv: 'x', stage: 'Bidding' }), false, true));
    expect(s.Valuation).toBe('done');
    expect(s.Auction).toBe('active');
    expect(s['LPAC Consent']).toBe('future');
  });

  it('lead selected (derived price on the deal) but not consented → LPAC Consent active', () => {
    const s = stateOf(deriveStages(deal({ cv: 'x', stage: 'LeadSelected', clearingPrice: '0.96' }), false, true));
    expect(s.Valuation).toBe('done');
    expect(s.Auction).toBe('done');
    expect(s['LPAC Consent']).toBe('active');
  });

  it('consented + valuation + derived clearing price → Elections active', () => {
    const s = stateOf(deriveStages(deal({ cv: 'x', stage: 'Consented', clearingPrice: '0.96' }), false, true));
    expect(s['LPAC Consent']).toBe('done');
    expect(s.Valuation).toBe('done');
    expect(s.Auction).toBe('done');
    expect(s.Elections).toBe('active');
  });

  it('settlement receipt present → every stage done', () => {
    const s = stateOf(deriveStages(deal({ cv: 'x', stage: 'Closed', clearingPrice: '0.96' }), true, true));
    expect(Object.values(s).every((v) => v === 'done')).toBe(true);
  });

  it('electing with both LPs filed → Elections done, Issuance active', () => {
    const s = stateOf(
      deriveStages(deal({ cv: 'x', stage: 'Electing', clearingPrice: '0.96' }), false, true, 2),
    );
    expect(s.Elections).toBe('done');
    expect(s.Issuance).toBe('active');
  });

  it('electing with only one LP filed → Elections still active', () => {
    // hasValuation: false — the seat cannot observe a ValuationReport directly, so this also
    // exercises the closure (Valuation done via later evidence) at the 1-of-2 threshold, not
    // just the >= EXPECTED_LPS guard.
    const s = stateOf(
      deriveStages(deal({ cv: 'x', stage: 'Electing', clearingPrice: '0.96' }), false, false, 1),
    );
    expect(s.Elections).toBe('active');
    expect(s.Valuation).toBe('done');
  });

  it('electing, both filed, IssuanceBasis anchored → Issuance done, Close active', () => {
    const s = stateOf(
      deriveStages(deal({ cv: 'x', stage: 'Electing', clearingPrice: '0.96' }), false, true, 2, true),
    );
    expect(s.Issuance).toBe('done');
    expect(s.Close).toBe('active');
  });

  it('blind seat (no ValuationReport it can observe) still shows Valuation done once the process moved past it', () => {
    // A buyer/LP seat never observes a ValuationReport (signatory agent/valuer, observers
    // gp + optional lpac), so hasValuation is false here — but the deal is Electing with a
    // clearing price, which is only possible if the valuation happened. Prefix closure
    // covers the blind spot.
    const s = stateOf(
      deriveStages(deal({ cv: 'x', stage: 'Electing', clearingPrice: '0.96' }), false, false, 2),
    );
    expect(s.Valuation).toBe('done');
  });

  it('receipt present but stage not yet Consented/Electing → LPAC Consent still done (defensive)', () => {
    // Close asserts stage ∈ {Consented, Electing}, and every read in this poll shares one
    // deduped ledger offset, so a live torn read (receipt present, `consented` false) is hard
    // to reach in practice. This pins the defense anyway: `closed` is OR'd into done[0]
    // directly, not only via the 1..5 closure, so a settled deal never renders LPAC Consent
    // (or anything else) as active regardless of what `stage` happens to read.
    const s = stateOf(deriveStages(deal({ cv: 'x', stage: 'LeadSelected' }), true, true, 2));
    expect(Object.values(s).every((v) => v === 'done')).toBe(true);
  });

  it('electionsFiled = 2 while stage is still Consented (Elections not open yet) → Elections still active', () => {
    // Pins the `stage === 'Electing'` guard: markers are not ledger-gated on the deal stage,
    // so a count alone (without the guard) would advance Elections past a still-open Auction.
    const s = stateOf(
      deriveStages(deal({ cv: 'x', stage: 'Consented', clearingPrice: '0.96' }), false, true, 2),
    );
    expect(s.Elections).toBe('active');
  });
});

const ME_PARTY = 'continuum-gp-demo::abc123';

describe('DealPage shell', () => {
  beforeEach(() => {
    installBackend({
      me: { role: 'gp', party: ME_PARTY, custodianName: 'Fireblocks — GP treasury' },
      registry: { parties: { gp: ME_PARTY }, custodians: { gp: 'Fireblocks — GP treasury' } },
    });
    vi.spyOn(reads, 'activeContracts').mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders the fund header, KPI row, and tab nav', async () => {
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    expect(await screen.findByText('Project Continuum CV I, L.P.')).toBeTruthy();
    expect(screen.getByTestId('kpi-row')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Overview/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Auction & Elections/ })).toBeTruthy();
    // No deal yet → Valuation is the active lifecycle stage (auction order: the
    // valuation anchors before the sealed-bid auction derives the price). The label
    // also names a tab, so read it from inside the stepper.
    await waitFor(() => {
      const stepper = screen.getAllByTestId('lifecycle-stepper')[0];
      const li = Array.from(stepper.querySelectorAll('li')).find((el) => el.textContent?.includes('Valuation'));
      expect(li?.getAttribute('aria-current')).toBe('step');
    });
    // Pending KPI placeholders show before any stage completes. The 'Winning bid' tile
    // was deleted globally (vanity derivation), so only Clearing price is Pending Auction.
    await waitFor(() => expect(screen.getByText('— Pending Auction')).toBeTruthy(), { timeout: 2500 });
    expect(screen.getByText('— Pending Issuance')).toBeTruthy();
  });
});

// The GP is not a stakeholder of a SealedBid or an LPElection — it CANNOT read them, and a
// page that polls for them counts zero forever. Oversight has to run on the contentless
// markers (BidFiled / ElectionFiled), which carry no amounts. These tests pin that: the deal
// page must count markers, and it must never have a private contract to leak in the first place.
describe('DealPage oversight — counts what it cannot read', () => {
  beforeEach(() => {
    installBackend({
      me: { role: 'gp', party: ME_PARTY, custodianName: 'Fireblocks — GP treasury' },
      registry: { parties: { gp: ME_PARTY }, custodians: { gp: 'Fireblocks — GP treasury' } },
    });
    // The GP's real projection: the deal, one bid marker, two election markers — and NOT one
    // SealedBid or LPElection, because the ledger would never hand it either.
    mockAcs([
      acsRow('d1', '#pkg:Deal:ContinuationDeal', {
        cv: 'Meridian CV I',
        stage: 'Electing',
        clearingPrice: '0.96',
        refNav: '500000000.0',
      }),
      acsRow('b1', '#pkg:Auction:BidFiled', {
        gp: ME_PARTY,
        lpac: 'lpac',
        buyer: 'continuum-buyer-x::ns',
        dealId: 'M1',
      }),
      acsRow('e1', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpExiting-x::ns', gp: ME_PARTY, dealId: 'M1' }),
      acsRow('e2', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpRolling-x::ns', gp: ME_PARTY, dealId: 'M1' }),
    ]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('counts filed elections from the markers', async () => {
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    expect(await screen.findByText('2 of 2 responded')).toBeTruthy();
  });

  it('2 of 2 elections filed marks the Elections step done and moves the stepper to Issuance', async () => {
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    await screen.findByText('2 of 2 responded');
    // "Elections" and "Issuance" also label KPI tiles, so scope the query to the stepper
    // itself rather than relying on DOM order between the header stepper and the KPI row.
    // Shell renders headSide twice (desktop sidebar + mobile position, one CSS-hidden), so
    // there are two lifecycle-stepper nodes in the DOM — both carry identical stage states.
    const stepper = within(screen.getAllByTestId('lifecycle-stepper')[0]);
    const electionsLi = stepper.getByText('Elections').closest('li');
    expect(electionsLi?.getAttribute('data-testid')).toBe('lc-step-done');
    const issuanceLi = stepper.getByText('Issuance').closest('li');
    expect(issuanceLi?.getAttribute('aria-current')).toBe('step');
  });

  it('reports the filed bid and elections without their contents', async () => {
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    expect(await screen.findByText(/filed a sealed bid — amount blind to you/)).toBeTruthy();
    expect(screen.getAllByText(/filed an election — roll\/sell sealed/)).toHaveLength(2);
    // The old feed printed "elected to SELL" / "elected to ROLL" off the private contract.
    expect(screen.queryByText(/elected to (SELL|ROLL)/)).toBeNull();
  });

  it('cannot leak a private contract even if one lands in this seat\'s projection', async () => {
    // This used to assert the page never REQUESTED SealedBid/LPElection. The poll now reads the
    // projection unfiltered and slices locally (one transfer instead of eight), so "what it asked
    // for" no longer distinguishes anything — the wire read was always a WildcardFilter anyway.
    // Serve both private contracts as if the ledger had handed them over, and pin the invariant
    // that actually matters: nothing rendered is derived from them. Counts come from the
    // contentless markers; the amounts never reach the page.
    mockAcs([
      acsRow('d1', '#pkg:Deal:ContinuationDeal', {
        cv: 'Meridian CV I',
        stage: 'Electing',
        clearingPrice: '0.96',
        refNav: '500000000.0',
      }),
      acsRow('b1', '#pkg:Auction:BidFiled', {
        gp: ME_PARTY,
        lpac: 'lpac',
        buyer: 'continuum-buyer-x::ns',
        dealId: 'M1',
      }),
      acsRow('e1', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpExiting-x::ns', gp: ME_PARTY, dealId: 'M1' }),
      acsRow('e2', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpRolling-x::ns', gp: ME_PARTY, dealId: 'M1' }),
      acsRow('sb1', '#pkg:Auction:SealedBid', {
        buyer: 'continuum-buyer-x::ns',
        dealId: 'M1',
        pricePct: '0.9123456789',
      }),
      acsRow('le1', '#pkg:Election:LPElection', {
        lp: 'continuum-lpExiting-x::ns',
        dealId: 'M1',
        rollNav: '0.0',
        sellNav: '300000000.4242',
      }),
    ]);
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    await screen.findByText('2 of 2 responded');
    expect(screen.queryByText(/0\.9123456789/)).toBeNull();
    expect(screen.queryByText(/300000000\.4242/)).toBeNull();
    expect(screen.queryByText(/elected to (SELL|ROLL)/)).toBeNull();
  });
});

// ElectionFiled has no on-ledger uniqueness constraint per LP: ExitingLP's electSell() creates
// a fresh marker on every submit, guarded only by a client-side `busy` flag, so a retried submit
// can double-file for ONE LP. The deal page must dedupe by the LP party before treating that as
// "2 of 2 responded" — otherwise a single LP's retry would wrongly advance the stepper.
describe('DealPage oversight — dedupes ElectionFiled by LP', () => {
  beforeEach(() => {
    installBackend({
      me: { role: 'gp', party: ME_PARTY, custodianName: 'Fireblocks — GP treasury' },
      registry: { parties: { gp: ME_PARTY }, custodians: { gp: 'Fireblocks — GP treasury' } },
    });
    mockAcs([
      acsRow('d1', '#pkg:Deal:ContinuationDeal', {
        cv: 'Meridian CV I',
        stage: 'Electing',
        clearingPrice: '0.96',
        refNav: '500000000.0',
      }),
      // Both markers are the SAME lp — a double-file, not two distinct LPs.
      acsRow('e1', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpExiting-x::ns', gp: ME_PARTY, dealId: 'M1' }),
      acsRow('e2', '#pkg:Election:ElectionFiled', { lp: 'continuum-lpExiting-x::ns', gp: ME_PARTY, dealId: 'M1' }),
    ]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('two markers from the same LP count as 1 of 2, and Elections is not done', async () => {
    render(
      <SessionProvider>
        <DealPage />
      </SessionProvider>,
    );
    expect(await screen.findByText('1 of 2 responded')).toBeTruthy();
    const stepper = within(screen.getAllByTestId('lifecycle-stepper')[0]);
    const electionsLi = stepper.getByText('Elections').closest('li');
    expect(electionsLi?.getAttribute('data-testid')).toBe('lc-step-active');
  });
});
