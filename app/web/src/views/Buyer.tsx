// Secondary Buyer — serves BOTH bidder seats (`buyer` = Northbeam, `buyerB` =
// Millbrook), parameterised off the session role; form defaults come from
// BID_BOOK[role]. Its custodian signs its transactions. The auction journey:
//   • Submit sealed bid  → SealedBid create + Solicitation.FileBid in ONE transaction
//     (the commitment is salted; the salt is persisted per deal+party — see lib/bidSalt)
//   • Reveal             → SealedBid.Reveal against this buyer's OWN RevealInvite once
//     the LPAC attests the sealed book (rival bidders never see it)
//   • Outcome            → won: your bid IS the clearing price; lost: the derived price,
//     plus a "Prove it" that re-reads this seat's own ACS to show no rival bid ever
//     entered its projection
//   • Accept exec delegation → EDP_Accept (once gp proposes it)
// Reads its own per-party projection only. Every write POSTs to /action — the custody
// backend signs. There is NO price input for anyone but this buyer's own bid.
import { useState } from 'react';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { useLedger, T, R, counter, DEAL_ID, DEMO, BID_BOOK, shortParty, type BidderRole } from '../lib/useLedger';
import { commitOf, damlDecimal, newSalt } from '../lib/auctionHash';
import { fileBid, revealBid, sealedBid } from '../lib/ops';
import { useSession } from '../state/WalletSession';
import HoldingReceipt from '../components/HoldingReceipt';
import SliderField from '../components/SliderField';
import { Card, StageHead, fmtM, fmtPct } from './shared';
import { ErrNote, pick, useAction, useRefresh } from './parts';

// `embedded` mounts only the cards for a given Deal Page tab (and drops the
// standalone StageHead + deal-summary chrome the page already renders).
export type BuyerSection = 'bid' | 'delegation' | 'holding';

export default function Buyer({ embedded }: { embedded?: BuyerSection[] } = {}) {
  const bare = !!embedded;
  const show = (s: BuyerSection) => !embedded || embedded.includes(s);
  const L = useLedger();
  const { role } = useSession();
  // Which finalist this seat is. buyerC is backend-held and never mounts this view.
  const bidderRole: BidderRole = role === 'buyerB' ? 'buyerB' : 'buyer';
  const book = BID_BOOK[bidderRole];
  const { busy, err, note, run } = useAction();
  const [deal, setDeal] = useState<ActiveContract | null>(null);
  const [sol, setSol] = useState<ActiveContract | null>(null);
  const [bid, setBid] = useState<ActiveContract | null>(null);
  const [invite, setInvite] = useState<ActiveContract | null>(null);
  const [revealed, setRevealed] = useState<ActiveContract | null>(null);
  const [prop, setProp] = useState<ActiveContract | null>(null);
  const [deleg, setDeleg] = useState<ActiveContract | null>(null);
  const [units, setUnits] = useState<number>(0);
  const [holding, setHolding] = useState<ActiveContract | null>(null);
  const [pct, setPct] = useState<string>(book.pctOfNav);
  const [capacity, setCapacity] = useState(book.capacity);
  const [sealedProofCount, setSealedProofCount] = useState<number | null>(null);

      // ONE ACS fetch, split by template — `myAcs` sends a wildcard query and narrows
      // client-side, so per-template reads pull the whole projection each time.
  const refresh = async (alive: () => boolean = () => true) => {
    const [d, s, b, inv, rev, p, dg, h] = await L.myAcsMany([
      R.deal,
      R.solicitation,
      R.sealedBid,
      R.revealInvite,
      R.revealedBid,
      R.execDelegProp,
      R.execDeleg,
      R.holding,
    ]);
    if (!alive()) return;
    // Scope every read to the CURRENT epoch's deal. The auction family (Solicitation,
    // SealedBid, RevealInvite, RevealedBid) keys on `dealId`, and Reveal asserts the
    // bid and its invite agree on it — so a SealedBid filed under any other id could
    // never be revealed. Only the deal itself is found by its display name `cv`.
    const forDeal = (c: ActiveContract) => c.args.dealId === DEAL_ID;
    setDeal(pick(d, (c) => c.args.cv === DEMO.cv));
    setSol(pick(s, forDeal));
    setBid(pick(b, (c) => c.args.buyer === L.me && forDeal(c)));
    setInvite(pick(inv, (c) => c.args.buyer === L.me && forDeal(c)));
    setRevealed(pick(rev, (c) => c.args.buyer === L.me && forDeal(c)));
    setProp(pick(p, (c) => c.args.party === L.me));
    setDeleg(pick(dg, (c) => c.args.party === L.me));
    const mine = h.filter((c) => c.args.owner === L.me && c.args.instId === DEMO.unit);
    setUnits(mine.reduce((s2, c) => s2 + Number(c.args.amount), 0));
    setHolding(pick(mine));
  };
  useRefresh(refresh, [L.me]);

  const stage = (deal?.args.stage as string) ?? null;
  /** Settled from this seat's own projection — spelled the same way in RollingLP. */
  const closed = stage === 'Closed';
  const clearing = deal?.args.clearingPrice != null ? Number(deal.args.clearingPrice) : null;
  // The lead's bid IS the clearing price (SelectLead reads it off the bid), so this
  // seat won exactly when its own revealed price equals the deal's derived price.
  const won = clearing != null && revealed != null && Number(revealed.args.pctOfNav) === clearing;

  // The bid and its marker go in ONE transaction: you cannot file a bid without announcing
  // THAT you bid. The SealedBid carries the amount + salt and has no observers — not even
  // the GP. The marker carries only a salted commitment (opaque to gp/lpac: prices live on
  // a small grid, the salt is what stops brute-forcing the digest). Splitting these into
  // two submits would let a bid exist that oversight cannot see.
  const submitBid = () =>
    run('bid', async () => {
      if (!sol) throw new Error('Bidding is not open yet — the GP opens the window first.');
      // Normalise to Daml's `show Decimal` rendering: the ledger recomputes the
      // commitment from the SealedBid fields at Reveal, so the strings hashed here must
      // be byte-identical to what the contract will `show`.
      const bidPct = damlDecimal(pct);
      const bidCap = damlDecimal(capacity);
      // The salt rides INTO the SealedBid below, which is where it needs to live:
      // Reveal takes only an invite, and the ledger recomputes the commitment from
      // the contract's own fields. Nothing else has to remember it.
      const salt = newSalt();
      const commitHash = await commitOf(DEAL_ID, L.me, bidPct, bidCap, salt);
      await L.submit(
        [
          sealedBid({ gp: counter.gp, buyer: L.me, deal: DEAL_ID, pctOfNav: bidPct, capacity: bidCap, salt }),
          fileBid(sol.contractId, { buyer: L.me, commitHash }),
        ],
        R.sealedBid,
        (c) => c.args.buyer === L.me && c.args.dealId === DEAL_ID,
      );
      await refresh();
      return 'Sealed bid signed and submitted — the room sees THAT you bid, never what you bid.';
    });

  const reveal = () =>
    run('reveal', async () => {
      if (!invite) throw new Error('No reveal invite yet — the LPAC attests the sealed book first.');
      if (!bid) {
        // Reveal is a choice ON the SealedBid, so without it in our projection there
        // is nothing to reveal and no way to re-prove the commitment.
        throw new Error(
          'Your sealed bid is not in your projection — re-sync and retry. Do not file a second bid: the roster is already sealed.',
        );
      }
      await L.submit(
        [revealBid(bid.contractId, invite.contractId)],
        R.revealedBid,
        (c) => c.args.buyer === L.me && c.args.dealId === DEAL_ID,
      );
      await refresh();
      return 'Bid revealed — to the GP only. Rival bidders still cannot see it.';
    });

  // Honest privacy proof (same pattern as the LP election's "Prove it's sealed"):
  // re-read this seat's OWN projection and show it holds no bid but its own. The
  // ledger enforces this — SealedBid/RevealedBid have a single buyer signatory
  // (RevealedBid adds only the GP as observer), so no rival's contract can ever
  // enter this party's activeContracts() result.
  const proveScoped = async () => {
    const [own, ownRevealed] = await Promise.all([L.myAcs(R.sealedBid), L.myAcs(R.revealedBid)]);
    const mine = [...own, ...ownRevealed].filter((c) => c.args.dealId === DEAL_ID);
    setSealedProofCount(mine.length);
  };

  const acceptDelegation = () =>
    run('accept', async () => {
      if (!prop) throw new Error('No ExecDelegationProposal addressed to you yet — the GP proposes it first.');
      await L.submit(
        [
          {
            ExerciseCommand: {
              templateId: T.execDelegProp,
              contractId: prop.contractId,
              choice: 'EDP_Accept',
              choiceArgument: {},
            },
          },
        ],
        R.execDeleg,
      );
      await refresh();
      return 'Execution delegation accepted — the GP may now settle your unit leg atomically at Close.';
    });

  // ── the bid card, phase by phase ─────────────────────────────────────────────
  const bidCard = () => {
    // Outcome: the lead was selected and the deal carries the DERIVED price.
    if (clearing != null && (revealed || bid)) {
      return (
        <div className="stack g3">
          {won ? (
            <>
              <span className="chip ok">You are the lead</span>
              <p className="hint" style={{ margin: 0 }}>
                Your bid set the clearing price for everyone — {fmtPct(clearing)} of NAV applies uniformly to
                the syndicate and to rolling LPs.
              </p>
            </>
          ) : (
            <>
              <span className="chip pending">Not selected</span>
              <p className="hint" style={{ margin: 0 }}>
                Lead selected at {fmtPct(clearing)} of NAV. You were not selected — and no rival ever saw your
                number.
              </p>
              <div className="actions">
                <button className="btn ghost" type="button" onClick={() => void proveScoped()}>
                  Prove it
                </button>
              </div>
            </>
          )}
          {sealedProofCount !== null && (
            <p className="hint">
              Your own ledger view holds {sealedProofCount} bid contract(s) — all yours. A bid's sole
              signatory is its buyer, so no other bidder's contract can ever surface in your
              activeContracts() query: there is no rival bid here to see.
            </p>
          )}
        </div>
      );
    }
    // Book sealed → this buyer's own invite is out: reveal.
    if (invite) {
      return (
        <div className="stack g3">
          <span className="chip sealed">Book sealed</span>
          <p className="hint" style={{ margin: 0 }}>
            Bidding closed — reveal your bid to the GP. Rival bidders never see it, before or after.
          </p>
          <div className="actions">
            <button className="btn primary" type="button" disabled={!!busy} onClick={reveal}>
              {busy === 'reveal' ? 'Signing…' : 'Reveal my bid to the GP'}
            </button>
          </div>
        </div>
      );
    }
    // Bid filed, window still open (or awaiting the seal).
    if (bid) {
      return (
        <div className="stack g3">
          <span className="chip ok">Your bid is in</span>
          <dl className="kv">
            <dt>Bid</dt>
            <dd>{fmtPct(bid.args.pctOfNav)} of NAV</dd>
            <dt>Capacity</dt>
            <dd>{fmtM(bid.args.capacity)}</dd>
          </dl>
          <span className="cant-see">
            No other buyer — and not the GP — can see this. Once the book seals, you get a private invite to
            reveal it to the GP alone.
          </span>
        </div>
      );
    }
    // Revealed but the GP has not applied the result yet.
    if (revealed) {
      return (
        <div className="stack g3">
          <span className="chip ok">Revealed to the GP</span>
          <p className="hint" style={{ margin: 0 }}>
            Your bid is on the GP's ranked book — awaiting lead selection. Rivals still cannot see it.
          </p>
        </div>
      );
    }
    // No bid yet: the form (only while the window is open).
    const windowOpen = stage === 'Bidding' && !!sol;
    return (
      <div className="stack g3">
        <div className="form-row">
          <label htmlFor="bp">Bid — % of NAV</label>
          <SliderField
            id="bp"
            min={0.8}
            max={1}
            step={0.005}
            value={pct}
            onChange={setPct}
            disabled={!windowOpen}
            format={(n) => `${(n * 100).toFixed(1).replace(/\.0$/, '')}% of NAV`}
            unit="% of NAV"
            scale={100}
            precision={1}
          />
        </div>
        <div className="form-row">
          <label htmlFor="bc">Capacity — NAV you'll absorb</label>
          <SliderField
            id="bc"
            min={1}
            max={600}
            step={1}
            value={String(Number(capacity) / 1_000_000)}
            onChange={(v) => setCapacity(`${v}000000.0`)}
            disabled={!windowOpen}
            format={(n) => `$${n.toFixed(0)}M`}
            unit="$M"
          />
        </div>
        <div className="actions">
          <button className="btn primary" type="button" disabled={!!busy || !windowOpen} onClick={submitBid}>
            {busy === 'bid' ? 'Signing…' : 'Submit sealed bid'}
          </button>
          {windowOpen ? (
            <span className="cant-see">Signed by your custodian — blind to other buyers.</span>
          ) : (
            <span className="hint">Waiting for the GP to open the bidding window.</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="stack g4">
      {!bare && (
        <StageHead
          tag={`SECONDARY BUYER · ${book.name.toUpperCase()}`}
          role="Buy-side"
          title="Bid sealed, buy the units"
          lede="Your bid is signed by your custodian and stays blind to every other buyer. If you win, YOUR bid becomes the clearing price — no one types it. No key ever touches this browser."
        />
      )}

      {!bare && (
        <Card title={deal ? (deal.args.cv as string) : 'Deal — not yet visible to you'}>
          <dl className="kv">
            <dt>Signed in as</dt>
            <dd className="mono">{shortParty(L.me)}</dd>
            <dt>Clearing price</dt>
            <dd>
              {clearing != null ? (
                `${fmtPct(clearing)} of NAV — derived from the winning bid`
              ) : (
                <span className="chip sealed">sealed — set by the auction, not by any party</span>
              )}
            </dd>
          </dl>
        </Card>
      )}

      {show('bid') && <Card title="Sealed bid">{bidCard()}</Card>}

      {show('delegation') && (
      <Card title="Execution delegation">
        <p className="hint" style={{ marginTop: 0 }}>
          Pre-authorize the GP to move your unit leg at Close — a propose/accept, not a key handover.
        </p>
        {deleg ? (
          <span className="chip ok">Delegation accepted</span>
        ) : (
          <div className="actions">
            <button className="btn" type="button" disabled={!!busy || !prop} onClick={acceptDelegation}>
              {busy === 'accept' ? 'Signing…' : 'Accept execution delegation'}
            </button>
            {!prop && <span className="hint">Waiting on the GP to propose the delegation.</span>}
          </div>
        )}
      </Card>
      )}

      {/* Gated on THIS epoch's close — the unit instrument id never rotates across resets. */}
      {show('holding') &&
        (closed && units > 0 && holding ? (
          <HoldingReceipt
            amount={units}
            clearingPct={Number(deal?.args.clearingPrice ?? 0)}
            metaHash={(holding.args.meta_ as Record<string, string> | undefined)?.['continuum/valuation-sha256'] ?? ''}
          />
        ) : (
          <Card title="My holding">
            <dl className="kv">
              <dt>CV units ({DEMO.unit})</dt>
              <dd className="mono">
                <span className="chip pending">none yet — settles at Close</span>
              </dd>
            </dl>
          </Card>
        ))}

      <ErrNote err={err} note={note} />
    </div>
  );
}
