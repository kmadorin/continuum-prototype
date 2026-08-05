// LPAC oversight (role `lpac`) — the governance / verification seat (State Street).
// Its journey is a REVIEW QUEUE, not a button list:
//   1. Review the deal-formation documents side by side — the Valuation Report
//      (signed by the independent valuer, Kroll) and the Fairness Opinion (signed
//      here). Each: title · signer · hash chip · Verify-on-ledger · View.
//   2. Sign the Fairness Opinion (the LPAC's own attestation, contentHash =
//      FAIRNESS_SHA256) and grant the conflict waiver the Close consumes.
//   3. Record LPAC consent — the four-eyes release lives in the Approval queue
//      (Overview tab); it advances the deal Setup → Consented.
//   4. Once consent is recorded the seat flips to READ-ONLY "oversight mode":
//      supervision is complete and time-stamped on-ledger.
//
// The Valuation Report is created by the VALUER (Kroll) now, not here — the LPAC
// only reviews/verifies it. Reads (its scoped oversight window): the deal,
// SettlementReceipt, FairnessDisclosure.
import { useState } from 'react';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { useLedger, T, R, counter, DEAL_ID, DEMO, shortParty } from '../lib/useLedger';
import { attestSeal } from '../lib/ops';
import { useSession } from '../state/WalletSession';
import { HashChip, VerifyBadge, useVerify } from '../components/DocVerify';
import { Card, StageHead, fmtM, fmtPct } from './shared';
import { ErrNote, pick, useAction, useRefresh } from './parts';

// `embedded` mounts only the cards for a given Deal Page tab (dropping the
// standalone StageHead + deal-summary chrome the page already renders). RecordConsent
// itself lives in the four-eyes Approval queue, not here. `auction` is the seat's
// sealed-book duty: attest the roster, then receive the scoped certificate.
export type LpacSection = 'governance' | 'auction' | 'window';

// A single reviewable document row inside the LPAC review queue — owns its own
// verify state (so the two docs verify independently) and renders the hash chip +
// View + Verify affordances the oversight seat needs.
function ReviewDoc({
  docName,
  title,
  signer,
  hash,
  anchored,
}: {
  docName: string;
  title: string;
  signer: string;
  hash: string;
  anchored: boolean;
}) {
  const { state, result, run } = useVerify(docName);
  return (
    <div className="card review-doc" data-testid="review-doc">
      <div className="stack g2">
        <div className="rd-head">
          <span className={`chip ${anchored ? 'ok' : 'pending'} val-badge`}>{anchored ? 'Anchored' : 'Not yet anchored'}</span>
          <span className="ph-meta mono">{docName}</span>
        </div>
        <div className="doc-title">{title}</div>
        <div className="doc-meta mono">Signed by {signer}</div>
        <div className="doc-hash-row">
          <span className="doc-hash-lab">sha256</span>
          <HashChip hash={hash} />
        </div>
        <div className="doc-actions">
          <a className="btn ghost sm" href={`/docs/${docName}`} target="_blank" rel="noopener noreferrer">
            View
          </a>
          <button type="button" className="btn ghost sm" onClick={run} disabled={state === 'loading'}>
            {state === 'loading' ? 'Verifying…' : 'Verify on-ledger'}
          </button>
          <VerifyBadge state={state} result={result} />
        </div>
      </div>
    </div>
  );
}

export default function LPAC({ embedded }: { embedded?: LpacSection[] } = {}) {
  const bare = !!embedded;
  const show = (s: LpacSection) => !embedded || embedded.includes(s);
  const L = useLedger();
  const { custodianName } = useSession();
  const { busy, err, note, run } = useAction();
  const [deal, setDeal] = useState<ActiveContract | null>(null);
  const [consent, setConsent] = useState<ActiveContract | null>(null);
  const [valuation, setValuation] = useState<ActiveContract | null>(null);
  const [opinion, setOpinion] = useState<ActiveContract | null>(null);
  const [disclosures, setDisclosures] = useState<ActiveContract[]>([]);
  const [markers, setMarkers] = useState<ActiveContract[]>([]);
  const [bookProp, setBookProp] = useState<ActiveContract | null>(null);
  const [attested, setAttested] = useState<ActiveContract | null>(null);
  const [cert, setCert] = useState<ActiveContract | null>(null);

  const refresh = async (alive: () => boolean = () => true) => {
    // No SettlementReceipt read: it is `signatory gp, observer room` (Deal.daml:122-131) and the
    // LPAC is neither, so it can never enter this seat's projection. FairnessDisclosure
    // (observer lpac) is this seat's post-close artifact. No SealedBid/RevealedBid read
    // EVER: the lpac is not a stakeholder of either — it counts markers and receives the
    // aggregate certificate, never the tape.
    const [d, c, v, o, f, mk, bp, ba, ac] = await L.myAcsMany([
      R.deal, R.consent, R.valuation, R.opinion, R.disclosure,
      R.bidFiled, R.bookProposal, R.bookAttestation, R.cert,
    ]);
    if (!alive()) return;
    // Scope EVERY read to the current epoch. The devnet is append-only and a demo reset only
    // rotates the join keys, so an unscoped read surfaces prior runs: an unscoped deal picked
    // the last epoch's `Closed` one, which flipped this seat into read-only "Oversight mode"
    // (hiding the fairness + waiver buttons) and opened the post-close window on a fresh deal.
    // `dealId` is the join key for the auction family AND the antecedent DAG. Only the
    // deal itself (found by `cv`) and the post-close FairnessDisclosure (Deal.daml:125)
    // key on the display name.
    setDeal(pick(d, (x) => x.args.cv === DEMO.cv));
    setConsent(pick(c, (x) => x.args.dealId === DEAL_ID));
    setValuation(pick(v, (x) => x.args.dealId === DEAL_ID));
    setOpinion(pick(o, (x) => x.args.dealId === DEAL_ID));
    setDisclosures(f.filter((x) => x.args.dealId === DEMO.cv));
    const forDeal = (x: ActiveContract) => x.args.dealId === DEAL_ID;
    setMarkers(mk.filter(forDeal));
    setBookProp(pick(bp, forDeal));
    setAttested(pick(ba, forDeal));
    setCert(pick(ac, forDeal));
  };
  useRefresh(refresh, [L.me]);

  // The roster the GP proposes vs the markers this seat OBSERVES on-ledger. The lpac is
  // the one party that sees every BidFiled, so it — and only it — can check "this roster
  // is the whole book" before signing. That check is the trust boundary: Daml cannot
  // enumerate the ACS, so the attestation is an off-ledger verification put on-ledger.
  const rosterBuyers = ((bookProp?.args.sealedRoster as { _1: string }[] | undefined) ?? []).map((t) => t._1);
  const markerBuyers = markers.map((m) => String(m.args.buyer));
  const rosterComplete =
    rosterBuyers.length === markerBuyers.length &&
    [...rosterBuyers].sort().join('|') === [...markerBuyers].sort().join('|');

  const attest = () =>
    run('attest', async () => {
      if (!bookProp) throw new Error('No sealed-book proposal from the GP yet.');
      if (!rosterComplete)
        throw new Error(
          'Roster does not match the bid markers you observe — do not sign an incomplete book.',
        );
      await L.submit([attestSeal(bookProp.contractId)], R.bookAttestation);
      await refresh();
      return 'Sealed book attested — your signature certifies the roster is the complete book. Reveal invites are out.';
    });

  const grantConsent = () =>
    run('grant', async () => {
      await L.submit(
        [
          {
            CreateCommand: {
              templateId: T.consent,
              createArguments: { gp: counter.gp, lpac: L.me, dealId: DEAL_ID, recusals: [], granted: true },
            },
          },
        ],
        R.consent,
      );
      await refresh();
      return 'LPAC consent granted — conflict waiver on record for the close.';
    });

  // The Fairness Opinion is the LPAC's OWN attestation (provider = lpac). Its
  // contentHash is the real sha256 of the served fairness document (FAIRNESS_SHA256),
  // so the Verify-on-ledger on this doc MATCHES. The Valuation Report is now signed
  // by the valuer (Kroll) — the LPAC only reviews/verifies it.
  const signFairness = () =>
    run('fairness', async () => {
      await L.submit(
        [
          {
            CreateCommand: {
              templateId: T.opinion,
              createArguments: {
                provider: L.me,
                gp: counter.gp,
                lpac: L.me,
                dealId: DEAL_ID,
                fairLow: '0.9',
                fairHigh: '1.0',
                opinionDate: DEMO.closeDate,
                contentHash: DEMO.fairnessContentHash,
              },
            },
          },
        ],
        R.opinion,
      );
      await refresh();
      return 'Fairness opinion signed and anchored — its sha256 matches the served document on Verify.';
    });

  const stage = (deal?.args.stage as string) ?? null;
  // The FairnessDisclosure is this seat's own post-close projection, epoch-scoped above.
  const closed = stage === 'Closed' || disclosures.length > 0;
  // RecordConsent (four-eyes release in the Approval queue) advances LeadSelected →
  // Consented — the LPAC consents against a KNOWN lead and price. An explicit stage
  // list, NOT "past Setup": Bidding/LeadSelected are pre-consent stages now, and the
  // old predicate would have flipped this seat read-only the moment bidding opened.
  const consentRecorded = !!stage && ['Consented', 'Electing', 'Closed'].includes(stage);
  const valuerName = 'Kroll Valuation Services';
  const lpacName = custodianName ?? 'State Street — LPAC';

  return (
    <div className="stack g4">
      {!bare && (
        <StageHead
          tag="OVERSIGHT"
          role="LPAC"
          title="Verify it was fair"
          lede="The governance seat. You review the deal-formation documents, record consent via your custodian's four-eyes release, and get a scoped window to verify the settled close — without ever seeing the live per-LP inputs."
        />
      )}

      {!bare && (
        <Card title={deal ? (deal.args.cv as string) : 'No deal in scope yet'}>
          <dl className="kv">
            <dt>Signed in as</dt>
            <dd className="mono">{shortParty(L.me)}</dd>
            <dt>Stage</dt>
            <dd>{stage ?? <span className="chip pending">not opened</span>}</dd>
            <dt>Clearing price</dt>
            <dd>{deal?.args.clearingPrice ? `${fmtPct(deal.args.clearingPrice)} of NAV` : <span className="chip sealed">sealed</span>}</dd>
            <dt>Reference NAV</dt>
            <dd>{deal ? fmtM(deal.args.refNav) : '—'}</dd>
          </dl>
        </Card>
      )}

      {show('governance') && (
        <div className="stack g4">
          {consentRecorded && (
            <div className="callout" data-testid="oversight-mode">
              <div className="ct">Oversight mode — consent recorded {DEMO.closeDate}</div>
              <p>
                LPAC's supervision is complete and time-stamped on-ledger. Your consent advanced the deal to{' '}
                <span className="mono">{stage}</span>; this seat is now read-only. You continue to verify the
                documents below and, after Close, the scoped fairness window.
              </p>
            </div>
          )}

          <div className="panel">
            <div className="panel-head">
              <h2>Review queue — deal formation</h2>
              {/* "read-only" only once BOTH governance artifacts exist — the stage advancing does
                  not finish this seat's work, and saying it did is what hid the missing signature. */}
              <span className="ph-meta">
                {opinion && consent
                  ? 'read-only'
                  : consentRecorded
                    ? `${[!opinion && 'fairness opinion', !consent && 'conflict waiver'].filter(Boolean).join(' + ')} still required`
                    : 'awaiting your consent'}
              </span>
            </div>
            <div className="panel-body">
              <div className="review-cols">
                <ReviewDoc
                  docName="valuation-report"
                  title="Valuation Report — Project Continuum CV I, L.P."
                  signer={valuerName}
                  hash={DEMO.contentHash}
                  anchored={!!valuation}
                />
                <ReviewDoc
                  docName="fairness-opinion"
                  title="Fairness Opinion — Project Continuum CV I, L.P."
                  signer={lpacName}
                  hash={DEMO.fairnessContentHash}
                  anchored={!!opinion}
                />
              </div>

              {/* Each button is gated on ITS OWN artifact, never on the deal stage. Both used to
                  live inside a `{!consentRecorded && …}` block, so the four-eyes release — which
                  only advances the deal, it does not create either contract — unmounted the sole
                  UI able to author them. Releasing before signing therefore stranded the epoch for
                  good: `IssuanceBasis` fetches a fairnessCid AND an lpacConsentCid (Issuance.daml:
                  38, 41), so with either missing the GP's basis step can never be assembled and
                  only a demo Reset escapes. Oversight mode is now about TONE (the callout above,
                  the read-only meta), not about hiding work that is still required. */}
              {(!opinion || !consent) && (
                <div className="stack g3" style={{ marginTop: 32 }}>
                  <div className="actions">
                    {!opinion && (
                      <button className="btn primary" type="button" disabled={!!busy} onClick={signFairness}>
                        {busy === 'fairness' ? 'Signing…' : 'Sign fairness opinion'}
                      </button>
                    )}
                    {!consent && (
                      <button className="btn ghost" type="button" disabled={!!busy} onClick={grantConsent}>
                        {busy === 'grant' ? 'Signing…' : 'Grant conflict waiver'}
                      </button>
                    )}
                  </div>
                  <p className="hint">
                    {consentRecorded ? (
                      <>
                        Consent is recorded, but the close still needs the document{!opinion && !consent ? 's' : ''}{' '}
                        above: the GP cannot assemble the issuance basis until{' '}
                        {!opinion && !consent
                          ? 'both are'
                          : !opinion
                            ? 'the fairness opinion is'
                            : 'the conflict waiver is'}{' '}
                        on-ledger.
                      </>
                    ) : (
                      <>
                        Once the auction selects a lead, record LPAC consent from your <b>Approval queue</b>
                        below — you consent against a known lead and derived price, and the four-eyes release
                        advances the deal so the GP can open elections.
                      </>
                    )}
                  </p>
                </div>
              )}
              {(opinion || consent) && (
                <p className="hint" style={{ marginTop: 16 }}>
                  {opinion && <>Fairness opinion signed. </>}
                  {consent && <>Conflict waiver on record.</>}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {show('auction') && (
      <Card title="Sealed-bid auction — oversight">
        {cert ? (
          // The scoped proof: the ILPA disclosure package (count, spread, winner,
          // justification, tabulation digest) — never the per-bidder tape.
          <div className="stack g3">
            <span className="chip ok">Auction certificate — signed by you and the GP</span>
            <dl className="kv">
              <dt>Clearing price</dt>
              <dd>{fmtPct(cert.args.clearingPct)} of NAV — read off the winning bid</dd>
              <dt>Lead</dt>
              <dd className="mono">{shortParty(String(cert.args.leadBuyer))}</dd>
              <dt>Bids</dt>
              <dd>
                {Number(cert.args.bidCount)} sealed, spread {fmtPct(cert.args.bidLow)}–{fmtPct(cert.args.bidHigh)}
              </dd>
              <dt>Lead was highest</dt>
              <dd>{cert.args.leadWasHighest ? 'Yes' : `No — justification: ${String(cert.args.justification ?? '')}`}</dd>
              <dt>Bid tabulation</dt>
              <dd>
                <HashChip hash={String(cert.args.bidTabulationHash)} />
              </dd>
            </dl>
            <span className="cant-see">
              You received the conflict package, not the bid tape — per-bidder amounts never entered your
              projection.
            </span>
          </div>
        ) : bookProp && !attested ? (
          // THE trust boundary: the LPAC signs that the proposed roster is the WHOLE
          // book. It can check, because it observes every BidFiled marker.
          <div className="stack g3">
            <p className="hint" style={{ marginTop: 0 }}>
              The GP proposes to seal a book of <b>{rosterBuyers.length}</b> bids. You observe{' '}
              <b>{markers.length}</b> bid markers on-ledger. Attesting is YOUR signature that this roster is
              the complete book — the certificate's integrity rests on it.
            </p>
            {!rosterComplete && (
              <div className="callout fail">
                <div className="ct">Roster mismatch</div>
                <p>The proposed roster does not match the markers you observe. Do not sign.</p>
              </div>
            )}
            <div className="actions">
              <button className="btn primary" type="button" disabled={!!busy || !rosterComplete} onClick={attest}>
                {busy === 'attest' ? 'Signing…' : 'Attest the sealed book'}
              </button>
            </div>
          </div>
        ) : attested ? (
          <div className="stack g3">
            <span className="chip ok">Book sealed and attested</span>
            <p className="hint" style={{ margin: 0 }}>
              Buyers are revealing to the GP — not to you. Your next artifact is the certificate: count,
              spread, lead and justification, never the amounts.
            </p>
          </div>
        ) : (
          <div className="stack g3">
            <dl className="kv">
              <dt>Sealed bids filed</dt>
              <dd>{markers.length}</dd>
            </dl>
            <span className="cant-see">
              Contents sealed from you and from the GP — you both see only THAT each finalist bid, plus a
              salted commitment.
            </span>
          </div>
        )}
      </Card>
      )}

      {show('window') && (
      <Card title="Scoped fairness window">
        {closed ? (
          <div className="stack g3">
            {disclosures.length ? (
              disclosures.map((d) => (
                <dl className="kv" key={d.contractId}>
                  <dt>Clearing %</dt>
                  <dd>{fmtPct(d.args.clearingPct)}</dd>
                  <dt>Total units</dt>
                  <dd className="mono">{Number(d.args.totalUnits).toLocaleString()}</dd>
                  <dt>Fairness hash</dt>
                  <dd className="mono">{String(d.args.fairnessHash)}</dd>
                </dl>
              ))
            ) : (
              <p className="hint">Close settled — no FairnessDisclosure in your projection yet.</p>
            )}
          </div>
        ) : (
          <p className="hint" style={{ marginTop: 0 }}>
            Before the close you see only that a deal exists — never the live sealed bids or per-LP elections.
            The scoped fairness view (SettlementReceipt + FairnessDisclosure) unlocks the moment the GP's atomic
            Close settles.
          </p>
        )}
      </Card>
      )}

      <ErrNote err={err} note={note} />
    </div>
  );
}
