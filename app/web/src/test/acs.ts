// One ACS fixture, served the way the real ledger client serves it.
//
// `HttpLedgerClient.activeContracts` sends a WildcardFilter and filters by template
// suffix CLIENT-side, so a filtered read (`myAcs`) and the single unfiltered read
// (`myAcsMany`) hit the same wire call and differ only in what they keep. Test mocks
// that branch on `opts.templateId` and return a fixture per branch encode the FILTERED
// shape only: the moment a view switches to `myAcsMany` — which reads unfiltered and
// slices locally — such a mock falls through to its `return []` and the view renders
// empty, failing for a reason that has nothing to do with the behavior under test.
//
// `mockAcs` takes the seat's whole projection once and applies the same `endsWith`
// match the client would, so both call shapes see the same contracts.
import { vi } from 'vitest';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { reads } from '../lib/useLedger';

/** One contract in a seat's ACS. `templateId` must carry a REAL suffix ('Deal:ContinuationDeal'). */
export const acsRow = (
  contractId: string,
  templateId: string,
  args: Record<string, unknown>,
): ActiveContract => ({ contractId, templateId, args });

/** Serve `rows` as this seat's ACS: filtered reads get their slice, unfiltered reads get everything. */
export const mockAcs = (rows: ActiveContract[]) =>
  vi
    .spyOn(reads, 'activeContracts')
    .mockImplementation(async (_party, opts = {}) =>
      opts.templateId ? rows.filter((r) => (r.templateId ?? '').endsWith(opts.templateId!)) : rows,
    );
