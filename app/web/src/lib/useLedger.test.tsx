// myAcsMany: one full-ACS read sliced locally per template suffix, replacing N
// `myAcs(suffix)` reads (N identical full-ACS downloads over the wire) with one. This
// pins the contract: one underlying `reads.activeContracts` call, the correct slice
// per suffix (same `endsWith` match `activeContracts` itself already applies), an
// empty array for a suffix with no matches, and slices returned in request order.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { SessionProvider } from '../state/WalletSession';
import { installBackend } from '../test/mockBackend';
import { useLedger, reads } from './useLedger';

const ME_PARTY = 'continuum-gp-demo::abc123';

function wrapper({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}

describe('useLedger().myAcsMany', () => {
  beforeEach(() => {
    installBackend({
      me: { role: 'gp', party: ME_PARTY, custodianName: 'Fireblocks — GP treasury' },
      registry: { parties: { gp: ME_PARTY }, custodians: { gp: 'Fireblocks — GP treasury' } },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('issues one activeContracts call and returns the correct per-suffix slice, in order', async () => {
    const acs = [
      { contractId: 'd1', templateId: '#pkg:Deal:ContinuationDeal', args: {} },
      { contractId: 'v1', templateId: '#pkg:Valuation:ValuationReport', args: {} },
      { contractId: 'v2', templateId: '#pkg:Valuation:ValuationReport', args: {} },
    ];
    const spy = vi.spyOn(reads, 'activeContracts').mockResolvedValue(acs as any);

    const { result } = renderHook(() => useLedger(), { wrapper });
    await waitFor(() => expect(result.current.me).toBe(ME_PARTY));

    const [deals, valuations, receipts] = await result.current.myAcsMany([
      'Deal:ContinuationDeal',
      'Valuation:ValuationReport',
      'Deal:SettlementReceipt', // no matches
    ]);

    expect(spy).toHaveBeenCalledTimes(1);
    // Unfiltered: no templateId, so the ONE call carries the whole projection and the
    // slicing happens locally.
    expect(spy).toHaveBeenCalledWith(ME_PARTY, {});
    expect(deals.map((c) => c.contractId)).toEqual(['d1']);
    expect(valuations.map((c) => c.contractId)).toEqual(['v1', 'v2']);
    expect(receipts).toEqual([]);
  });
});
