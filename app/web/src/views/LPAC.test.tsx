// LPAC tests: the governance seat is a REVIEW QUEUE (two deal-formation documents side
// by side) whose two signing actions are gated on THEIR OWN artifacts, and which reads as
// read-only "oversight mode" once both are on-ledger.
//
// The stage is deliberately NOT the gate. Both buttons used to sit inside a block keyed on
// `stage !== 'Setup'`, so the four-eyes release — which advances the deal without creating
// either contract — unmounted the only UI that could author them, stranding the epoch:
// IssuanceBasis needs a fairnessCid AND an lpacConsentCid, so the GP's basis step could
// never be assembled and only a demo Reset escaped.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { SessionProvider } from '../state/WalletSession';
import { ToastProvider } from '../state/Toast';
import { installBackend } from '../test/mockBackend';
import { acsRow, mockAcs } from '../test/acs';
import LPAC from './LPAC';

const ME = 'continuum-lpac-demo::abc123';
const deal = (stage: string): ActiveContract =>
  acsRow('d1', '#pkg:Deal:ContinuationDeal', {
    cv: 'Meridian CV I',
    dealId: 'M1',
    stage,
    refNav: '500000000.0',
  });

function mounted(node: ReactNode) {
  return render(
    <ToastProvider>
      <SessionProvider>{node}</SessionProvider>
    </ToastProvider>,
  );
}

// One ACS fixture for the seat — `mockAcs` serves it to filtered and unfiltered reads
// alike, so this stays correct whether the view reads per-template or in one batch.
const opinionRow = acsRow('o1', '#pkg:Valuation:FairnessOpinion', {
  dealId: 'M1',
  provider: ME,
  contentHash: 'ff',
});
const consentRow = acsRow('c1', '#pkg:Consent:LPACConsent', { dealId: 'M1', lpac: ME, granted: true });

function mockReads(dealStage: string | null, signed: { opinion?: boolean; consent?: boolean } = {}) {
  mockAcs([
    ...(dealStage ? [deal(dealStage)] : []),
    ...(signed.opinion ? [opinionRow] : []),
    ...(signed.consent ? [consentRow] : []),
  ]);
}

describe('LPAC review queue + oversight mode', () => {
  beforeEach(() => {
    installBackend({
      me: { role: 'lpac', party: ME, custodianName: 'State Street — LPAC' },
      registry: { parties: { gp: 'gp::ns', lpac: ME }, custodians: { lpac: 'State Street — LPAC' } },
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the two-document review queue + sign-fairness action while consent is pending (Setup)', async () => {
    mockReads('Setup');
    mounted(<LPAC embedded={['governance']} />);
    // Two reviewable documents (valuation + fairness) side by side.
    await waitFor(() => expect(screen.getAllByTestId('review-doc')).toHaveLength(2));
    expect(screen.getByRole('button', { name: /Sign fairness opinion/i })).toBeTruthy();
    // Not yet in oversight mode.
    expect(screen.queryByTestId('oversight-mode')).toBeNull();
  });

  it('still offers both signatures after consent is recorded, if their artifacts are missing', async () => {
    // THE DEADLOCK REGRESSION. Recording consent advances the deal but creates neither the
    // FairnessOpinion nor the LPACConsent. If advancing hides the buttons, nothing on any seat
    // can ever author them and the close is unreachable for the whole epoch.
    mockReads('Consented');
    mounted(<LPAC embedded={['governance']} />);
    await waitFor(() => expect(screen.getByTestId('oversight-mode')).toBeTruthy());
    expect(screen.getByRole('button', { name: /Sign fairness opinion/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Grant conflict waiver/i })).toBeTruthy();
    // And the seat says what is still owed rather than claiming it is done.
    expect(screen.getByText(/fairness opinion \+ conflict waiver still required/i)).toBeTruthy();
  });

  it('drops each action as its own artifact lands, independently', async () => {
    mockReads('Consented', { opinion: true });
    mounted(<LPAC embedded={['governance']} />);
    await waitFor(() => expect(screen.getByTestId('oversight-mode')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Sign fairness opinion/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Grant conflict waiver/i })).toBeTruthy();
    expect(screen.getByText(/conflict waiver still required/i)).toBeTruthy();
  });

  it('is genuinely read-only once BOTH governance artifacts are on-ledger', async () => {
    mockReads('Consented', { opinion: true, consent: true });
    mounted(<LPAC embedded={['governance']} />);
    await waitFor(() => expect(screen.getByTestId('oversight-mode')).toBeTruthy());
    expect(screen.getByText(/Oversight mode — consent recorded/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sign fairness opinion/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Grant conflict waiver/i })).toBeNull();
    // Exact string, not a regex: the oversight callout prose also contains "read-only".
    expect(screen.getByText('read-only')).toBeTruthy();
  });
});
