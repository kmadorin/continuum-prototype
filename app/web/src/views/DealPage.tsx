// Shared Deal Page — the JPM-grade fund product every signed-in role lands on. It
// replaces the old per-role button panels with one document-backed lifecycle:
//
//   Header (fund identity + lifecycle stepper)
//   Sticky KPI stat row (NAV · Clearing · Winning bid · Elections · Units issued)
//   Tab nav: Overview · Valuation · Auction & Elections · Settlement · Documents · Ledger
//
// Everyone sees the SAME structure; the signed-in role only sets emphasis and which
// contextual CTA is enabled. The existing role commands are preserved verbatim — the
// role views mount `embedded` under the tab where their CTA belongs (Task 1 keeps the
// wiring; the rich per-tab designs land in later tasks). The Ledger tab is the
// existing custody Audit trail + Inspector, demoted here.
//
// Stepper/KPI derivation reads the ContinuationDeal + SettlementReceipt from THIS
// party's own ACS projection, so the chrome reflects real on-ledger state, never a
// local flag. NAV (independent) is a placeholder until the Valuation build wires the
// real ValuationReport read (noted below).
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { ActiveContract } from '../../../ledger-client/src/types';
import { useLedger, R, DEMO, DEAL_ID, custodians, shortParty } from '../lib/useLedger';
import { useSession, type Role } from '../state/WalletSession';
import { useInspector } from '../state/Inspector';
import { pick } from './parts';
import Stepper, { type Stage } from '../components/Stepper';
import KpiRow, { type Kpi } from '../components/KpiRow';
import { type TabDef } from '../components/Tabs';
import Shell from '../components/Shell';
import Advisor from './Advisor';
import AuditTrail from './AuditTrail';
import ApprovalQueue, { usePendingApprovals } from './ApprovalQueue';
import ValuationTab from './ValuationTab';
import DocumentsTab from './DocumentsTab';

const fmtUsdM = (n: number) => `$${(n / 1_000_000).toFixed(1)}M`;

type TabId = 'overview' | 'valuation' | 'auction' | 'settlement' | 'documents' | 'ledger';

// ── lifecycle derivation ──────────────────────────────────────────────────────
const STAGE_LABELS = ['LPAC Consent', 'Valuation', 'Auction', 'Elections', 'Issuance', 'Close'] as const;

const EXPECTED_LPS = 2;

/**
 * Map the on-ledger deal state to the six-stage stepper, in ILPA order: LPAC waives
 * the conflict / blesses the PROCESS before it runs (it does not approve the price),
 * so LPAC Consent leads, then the independent Valuation validates, then the Auction
 * discovers the price.
 *
 * There is no on-ledger deal STAGE for Elections/Issuance/Close: the Daml `Stage`
 * enum is Setup | Bidding | LeadSelected | Consented | Electing | Closed | Broken —
 * once the deal enters `Electing` there is nothing further to read off `deal.args.stage`
 * until it flips to `Closed`. "Elections done" and "Issuance done" are therefore
 * derived from side evidence this seat's ACS happens to carry: the contentless
 * `ElectionFiled` marker count (oversight-only — the GP never sees the roll/sell
 * amounts) and the presence of an `IssuanceBasis` (gp-signatory, no observers, so
 * only the GP ever sees one — every other seat degrades to "not done" here, which
 * prefix closure below papers over once Close actually happens).
 *
 * Because per-seat visibility differs — ValuationReport: signatory `agent`/valuer,
 * observers gp + optional lpac (buyer/LP seats never see it); ElectionFiled: signatory
 * `lp`, observer gp (an LP sees its OWN marker but not its counterpart's, so the
 * derivation's correctness for LP seats depends on EXPECTED_LPS > 1 — at 1, an LP would
 * mark Elections done off its own election alone); IssuanceBasis: gp only, no observers
 * at all — a seat can easily be unable to observe the very fact that would mark an
 * EARLIER stage done even though the deal has demonstrably moved past it. We fix that
 * with monotone prefix closure over Valuation..Close (indices 1..5): a stage counts as
 * done if its own evidence is true OR any LATER stage's evidence is true — the process
 * cannot be in Electing without a clearing price having existed, so a buyer/LP seat that
 * never saw the ValuationReport still shows Valuation as done.
 *
 * `LPAC Consent` (index 0) is DELIBERATELY EXCLUDED from that closure. In ILPA order
 * the LPAC blesses the PROCESS in parallel with (not strictly before) the substance —
 * the valuer can anchor a valuation before consent is recorded — so consent is not a
 * pipeline antecedent the way Valuation → Auction → Elections → Issuance → Close are.
 * `done[0]` is `consented || closed` — `closed` is OR'd in directly (not via the
 * transitive closure loop) because a settled deal must never render an active stage.
 *
 * The `stage === 'Electing'` guard on the Elections evidence matters because
 * `ElectionFiled` creation is not ledger-gated on the deal stage: without the guard, a
 * marker filed before `OpenElections` runs (the choice that advances the deal into
 * `Electing`) would advance the stepper past a still-open Auction.
 *
 * Elections-complete (2 of 2 filed) is an OVERSIGHT-side derivation, not an on-ledger
 * fact — the window stays soft on-ledger even after 2/2 because `LPElection.Amend`
 * exists until Close, so an LP can still revise until the GP actually runs it.
 */
export function deriveStages(
  deal: ActiveContract | null,
  hasReceipt: boolean,
  hasValuation: boolean,
  electionsFiled = 0,
  hasBasis = false,
): Stage[] {
  const stage = (deal?.args.stage as string | undefined) ?? undefined;
  const hasClearing = !!deal?.args.clearingPrice;
  const consented = stage === 'Consented' || stage === 'Electing' || stage === 'Closed';
  const closed = stage === 'Closed' || hasReceipt;
  const electionsComplete = stage === 'Electing' && electionsFiled >= EXPECTED_LPS;

  // Direct (own-stage) evidence, in STAGE_LABELS display order.
  const evidence: boolean[] = [consented, hasValuation, hasClearing, electionsComplete, hasBasis, closed];

  // Monotone prefix closure over indices 1..5 (Valuation..Close) ONLY — a stage is done
  // if its own evidence holds or any LATER stage's evidence does. Index 0 (LPAC Consent)
  // is excluded per the comment above.
  const done = evidence.slice();
  for (let i = evidence.length - 2; i >= 1; i--) done[i] = done[i] || done[i + 1];
  done[0] = evidence[0] || closed;

  const firstOpen = done.findIndex((d) => !d);
  return STAGE_LABELS.map((label, i) => ({
    label,
    state: done[i] ? 'done' : i === firstOpen ? 'active' : 'future',
  }));
}

/** One-liner steering the signed-in role at the current lifecycle stage. */
function whatNext(role: Role, activeLabel: string | null, hasDeal: boolean): string {
  // BEFORE the room exists there is no stage to steer by, and the stepper cannot supply one:
  // the independent valuation is auto-anchored on boot, so `Valuation` is already `done` and
  // `LPAC Consent` is the first active stage from the very start. Every seat was therefore
  // told to await a consent for a deal that did not exist, and the GP's actual first action
  // (Open closing room) was named by a stage label that can never be active.
  if (!hasDeal) {
    return role === 'gp'
      ? 'Open the closing room on the Valuation tab to start the deal — it is the request for the independent valuation and it opens the room to every seat.'
      : 'Waiting on the GP to open the closing room. Nothing is on-ledger for this deal yet.';
  }
  if (!activeLabel) return 'Deal closed — the settlement receipt is anchored on-ledger. Verify it in the Ledger tab.';
  const m: Record<string, Partial<Record<Role, string>>> = {
    Valuation: {
      gp: 'Open the closing room, then set the clearing price once the independent valuation is in.',
      valuer: 'The GP opened the closing room — that is the request for your independent valuation. Sign and anchor it on the Valuation tab; your hash becomes the reference every seat verifies.',
      lpac: 'Review and verify the valuation + fairness documents on the Valuation tab.',
      buyer: 'Review the independent valuation, then ready your sealed bid.',
      lpExiting: 'Await the independent valuation — your sell decision comes after the price is set.',
      lpRolling: 'Await the independent valuation — weigh roll vs sell once the price is set.',
    },
    'LPAC Consent': {
      gp: 'Awaiting LPAC consent — it advances the deal so you can open elections.',
      lpac: 'Record LPAC consent from your Approval queue to open the room.',
    },
    Auction: {
      gp: 'Set the clearing price and disclose it to the room (Valuation tab).',
      buyer: 'Submit your sealed bid on the Auction & Elections tab — blind to every other buyer.',
      lpExiting: 'The auction is clearing — your election opens next.',
      lpRolling: 'The auction is clearing — your roll/sell election opens next.',
    },
    Elections: {
      // Elections is the ACTIVE stage — they are already open, and not yet 2 of 2 filed
      // (once both LPs file, the stepper's evidence-driven derivation moves the GP straight
      // to the Issuance entry below at 2/2, so this copy only ever shows mid-window).
      gp: 'Elections are open — awaiting LP responses; you see only that they filed, never the amounts.',
      buyer: 'Accept your execution delegation so the GP can settle your unit leg at Close.',
      lpExiting: 'Elect to sell at the clearing price on the Auction & Elections tab.',
      lpRolling: 'Compare roll vs sell, then file your election on the Auction & Elections tab.',
    },
    Issuance: {
      gp: 'Issue units and run the atomic Close on the Settlement tab.',
    },
    Close: {
      gp: 'Run the atomic Close on the Settlement tab — one transaction settles every leg.',
    },
  };
  return m[activeLabel]?.[role] ?? `Awaiting the GP to progress the ${activeLabel} stage.`;
}

// ── activity feed ─────────────────────────────────────────────────────────────
type FeedItem = { text: string; tone: 'ok' | 'info' };

function buildFeed(s: {
  deal: ActiveContract | null;
  elections: ActiveContract[];
  bids: ActiveContract[];
  consents: ActiveContract[];
  valuations: ActiveContract[];
  opinions: ActiveContract[];
  receipts: ActiveContract[];
}): FeedItem[] {
  const f: FeedItem[] = [];
  if (s.deal) f.push({ text: `Continuation vehicle opened — ${String(s.deal.args.cv)}`, tone: 'info' });
  s.valuations.forEach(() => f.push({ text: 'Independent valuation report anchored', tone: 'ok' }));
  s.opinions.forEach(() => f.push({ text: 'Fairness opinion anchored', tone: 'ok' }));
  s.consents.forEach(() => f.push({ text: 'LPAC recorded consent', tone: 'ok' }));
  if (s.deal?.args.clearingPrice) {
    const pct = Math.round(Number(s.deal.args.clearingPrice) * 100);
    f.push({ text: `Clearing price set — ${pct}% of NAV`, tone: 'ok' });
  }
  // Both feeds are built from the CONTENTLESS markers — the only thing the GP can see. The
  // amounts behind them are in contracts the GP is not a stakeholder of, which is the point:
  // the organizer of the auction cannot read the auction.
  s.bids.forEach((b) =>
    f.push({ text: `${shortParty(String(b.args.buyer))} filed a sealed bid — amount blind to you`, tone: 'info' }),
  );
  s.elections.forEach((e) =>
    f.push({ text: `${shortParty(String(e.args.lp))} filed an election — roll/sell sealed`, tone: 'info' }),
  );
  for (const r of s.receipts) {
    f.push({ text: `Settlement receipt issued — ${String(r.args.totalUnits)} CV units`, tone: 'ok' });
  }
  return f.reverse(); // newest lifecycle event first
}

export default function DealPage() {
  const L = useLedger();
  const { role } = useSession();
  const inspector = useInspector();
  const [tab, setTab] = useState<TabId>('overview');

  const [deal, setDeal] = useState<ActiveContract | null>(null);
  // Values popping in one poll after mount shifted the whole page. The KPI row shows
  // equal-sized skeletons until the first read lands AND a short floor elapses, then
  // swaps once — same tile heights, no jump.
  const [loaded, setLoaded] = useState(false);
  const [minShown, setMinShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setMinShown(true), 500);
    return () => clearTimeout(t);
  }, []);
  const [receipts, setReceipts] = useState<ActiveContract[]>([]);
  const [elections, setElections] = useState<ActiveContract[]>([]);
  const [bids, setBids] = useState<ActiveContract[]>([]);
  const [consents, setConsents] = useState<ActiveContract[]>([]);
  const [valuations, setValuations] = useState<ActiveContract[]>([]);
  const [opinions, setOpinions] = useState<ActiveContract[]>([]);
  // IssuanceBasis has signatory gp and NO observers — every other seat's read comes
  // back empty. That is the intended degradation (only the GP can ever mark Issuance
  // done from direct evidence); prefix closure covers the other seats once Close fires.
  const [bases, setBases] = useState<ActiveContract[]>([]);

  const { items: approvals } = usePendingApprovals();

  // Poll this party's own projection so the stepper + KPI row track real state.
  useEffect(() => {
    let on = true;
    const tick = async () => {
      try {
        // Elections + bids come from the MARKERS (ElectionFiled / BidFiled), never from the
        // private LPElection / SealedBid: those have a single signatory and no observers, so
        // this seat could poll them forever and always read zero — which is exactly what the
        // deal page used to do ("0 of 2 responded" with both elections filed).
        const [d, rec, el, sb, cons, val, op, bas] = await Promise.all([
          L.myAcs(R.deal),
          L.myAcs(R.receipt),
          L.myAcs(R.electionFiled),
          L.myAcs(R.bidFiled),
          L.myAcs(R.consent),
          L.myAcs(R.valuation),
          L.myAcs(R.opinion),
          L.myAcs(R.basis),
        ]);
        if (!on) return;
        // Scope every read to the CURRENT epoch — the shared devnet keeps prior-epoch
        // contracts (reset bumps the id but never archives them), so an unscoped read
        // leaks stale bids/valuations/receipts into the feed + KPI tiles. Markers,
        // valuations, opinions and consents key on the short dealId (DEAL_ID = "M6");
        // SettlementReceipt keys on the cv name (Deal.daml creates it with dealId = cv).
        const inDeal = (c: ActiveContract) => c.args.dealId === DEAL_ID;
        setDeal(pick(d, (c) => c.args.cv === DEMO.cv));
        setReceipts(rec.filter((c) => c.args.dealId === DEMO.cv));
        setElections(el.filter(inDeal));
        setBids(sb.filter(inDeal));
        setConsents(cons.filter(inDeal));
        setValuations(val.filter(inDeal));
        setOpinions(op.filter(inDeal));
        setBases(bas.filter(inDeal));
        setLoaded(true);
      } catch {
        /* transient read error — next tick retries */
      }
    };
    void tick(); // initial load ALWAYS runs (even hidden) so a backgrounded tab isn't blank
    // Recurring poll only while visible — 5 of the 6 seat tabs sit backgrounded and idle.
    const id = setInterval(() => { if (!document.hidden) void tick(); }, 5000);
    // Refetch immediately when the tab regains focus, so a backgrounded seat is current the
    // moment you look at it despite the paused polling above.
    const onVis = () => { if (!document.hidden) void tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      on = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [L]);

  const hasReceipt = receipts.length > 0;
  // ElectionFiled carries no on-ledger uniqueness constraint per LP — ExitingLP's electSell()
  // creates a fresh marker on every submit, guarded only by a client-side `busy` flag, so a
  // double-file by ONE LP (e.g. a retried submit) would otherwise read as "2 of 2" and wrongly
  // advance the stepper. Dedupe by the LP party before counting.
  const electingLps = new Set(elections.map((e) => String(e.args.lp))).size;
  const stages = deriveStages(deal, hasReceipt, valuations.length > 0, electingLps, bases.length > 0);
  const activeLabel = stages.find((s) => s.state === 'active')?.label ?? null;
  const stageName = (deal?.args.stage as string | undefined) ?? undefined;
  const electionsPhase = stageName === 'Electing' || stageName === 'Closed' || hasReceipt;

  // ── KPI tiles ───────────────────────────────────────────────────────────────
  const clearingPct = deal?.args.clearingPrice != null ? Number(deal.args.clearingPrice) : null;
  // NAV (independent): read from the on-chain ValuationReport once the valuer anchors it
  // (gp/valuer observe it). Pending until then — the valuation is a real gated step, not pre-baked.
  const valuation = valuations[0] ?? null;
  const navMid =
    valuation != null ? (Number(valuation.args.navLow) + Number(valuation.args.navHigh)) / 2 : null;
  const clearingUsd = clearingPct != null && navMid != null ? navMid * clearingPct : null;
  const receipt = receipts[0] ?? null;

  const tiles: Kpi[] = [
    navMid != null
      ? {
          label: 'NAV (independent)',
          value: fmtUsdM(navMid),
          sub: 'Kroll Valuation Services',
          asOf: (valuation!.args.asOfDate as string) || DEMO.closeDate,
        }
      : { label: 'NAV (independent)', value: '— Pending Valuation', pending: true },
    clearingPct != null
      ? {
          label: 'Clearing price',
          value: `${Math.round(clearingPct * 100)}% of NAV`,
          ...(clearingUsd != null ? { sub: fmtUsdM(clearingUsd) } : {}),
          asOf: DEMO.closeDate,
        }
      : {
          label: 'Clearing price',
          value: '— Pending Auction',
          pending: true,
          // Pre-clearing, the count of filed bids is everything the organizer of the auction
          // is entitled to know — and, until now, more than it could see.
          ...(bids.length ? { sub: `${bids.length} sealed ${bids.length === 1 ? 'bid' : 'bids'} filed — amounts blind` } : {}),
        },
    electionsPhase
      ? {
          label: 'Elections',
          value: `${electingLps} of ${EXPECTED_LPS} responded`,
          sub: 'Roll / Sell — amounts sealed',
          asOf: DEMO.closeDate,
        }
      : { label: 'Elections', value: '— Pending Elections', pending: true },
    receipt
      ? (() => {
          // The receipt is authoritative when it carries the count; some ledger
          // projections omit `totalUnits`, so never let Number(undefined) → "NaN"
          // reach the tile. Units are issued @ $1.00 ≡ the clearing USD, so fall
          // back to that (matches the on-ledger PSA price) before giving up to "—".
          const fromReceipt = Number(receipt.args.totalUnits);
          const units = Number.isFinite(fromReceipt)
            ? fromReceipt
            : clearingUsd != null
              ? Math.round(clearingUsd)
              : null;
          return {
            label: 'CV units issued',
            value: units != null ? units.toLocaleString() : '—',
            sub: '@ $1.00',
            asOf: DEMO.closeDate,
          };
        })()
      : { label: 'CV units issued', value: '— Pending Issuance', pending: true },
  ];

  // ── sections (sidebar nav) ────────────────────────────────────────────────
  const tabs: TabDef[] = [
    { id: 'overview', label: 'Overview', badge: approvals.length || undefined },
    { id: 'valuation', label: 'Valuation' },
    { id: 'auction', label: 'Auction & Elections' },
    { id: 'settlement', label: 'Settlement' },
    { id: 'documents', label: 'Documents' },
    { id: 'ledger', label: 'Ledger' },
  ];

  const feed = buildFeed({ deal, elections, bids, consents, valuations, opinions, receipts });

  return (
    <Shell
      nav={tabs}
      current={tab}
      onNav={(id) => setTab(id as TabId)}
      navLabel="Deal"
      eyebrow="GP-led continuation vehicle"
      title="Project Continuum CV I, L.P."
      // The sponsor is the advisory firm running the deal. Fireblocks is the CUSTODIAN that
      // holds this seat's key — that lives in the sidebar identity, not on the sponsor line.
      subtitle="Sponsor: Whitfield Advisory · Meridian Growth Fund III"
      headSide={<Stepper stages={stages} size="compact" />}
      status={
        !loaded || !minShown ? (
          <span className="sd-ghost" aria-hidden="true" />
        ) : stageName ? (
          <span className="chip sealed">{stageName}</span>
        ) : (
          <span className="sd-none">—</span>
        )
      }
    >
      {/* Sticky KPI row -------------------------------------------------------- */}
      <KpiRow tiles={tiles} onInspect={inspector.open} loading={!loaded || !minShown} />

      <div className="deal-panel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'overview' && (
          <OverviewTab
            role={role}
            whatNext={whatNext(role ?? 'gp', activeLabel, !!deal)}
            feed={feed}
            hasApprovals={approvals.length > 0}
          />
        )}

        {tab === 'valuation' && (
          <div className="stack g4">
            <ValuationTab
              report={pick(valuations)}
              clearingPrice={deal?.args.clearingPrice != null ? Number(deal.args.clearingPrice) : null}
              unitsIssued={receipt ? Number(receipt.args.totalUnits) : null}
              onNavigate={setTab}
            />
            <Advisor embedded={['clearing']} />
          </div>
        )}

        {tab === 'auction' && (
          <TabActions
            title="Auction & Elections"
            note="Sealed-bid auction and per-LP roll/sell elections. Amounts stay peer-blind — you see only that a bid or election was filed, never the figures, until the atomic Close. Open elections once the deal is Consented."
          >
            <Advisor embedded={['elections']} />
          </TabActions>
        )}

        {tab === 'settlement' && (
          <TabActions
            title="Settlement"
            note="Issue units through the gate-ceremony — the ledger will not mint until all four proofs are anchored — then fire one atomic Close that moves every leg. Counterparties pre-authorize their legs in their own seats."
          >
            <Advisor embedded={['ceremony', 'settlement']} />
          </TabActions>
        )}

        {tab === 'documents' && <DocumentsTab />}

        {tab === 'ledger' && <AuditTrail />}
      </div>
    </Shell>
  );
}

// Overview tab: what-happens-next + recent activity, plus the four-eyes Approval
// queue when this party has items awaiting its signature. (The stepper lives in the
// page header — it used to be repeated here verbatim.)
function OverviewTab({
  role,
  whatNext,
  feed,
  hasApprovals,
}: {
  role: Role | null;
  whatNext: string;
  feed: FeedItem[];
  hasApprovals: boolean;
}) {
  // The header already carries the stepper; repeating it verbatim in a "Lifecycle" card said
  // the same thing twice and pushed the only thing the Overview adds — what to do next, and
  // what just happened — below the fold.
  // Two columns on wide screens: your move (and anything awaiting your signature)
  // on the left, the projection's event feed on the right.
  return (
    <div className="cols-main-side">
      <div className="col">
        <div className="callout">
          <div className="ct">What happens next{role ? ` · ${role}` : ''}</div>
          <p>{whatNext}</p>
        </div>

        {hasApprovals && <ApprovalQueue />}

        <ParticipantsPanel />
      </div>

      <div className="col">
        <div className="panel">
          <div className="panel-head">
            <h2>Recent activity</h2>
            <span className="ph-meta">{feed.length ? `${feed.length} event${feed.length === 1 ? '' : 's'}` : 'nothing yet'}</span>
          </div>
          <div className="panel-body flush">
            {feed.length ? (
              <ul className="activity">
                {feed.map((f, i) => (
                  <li key={`${f.text}-${i}`} className={f.tone}>
                    <span className="a-dot" aria-hidden="true" />
                    <span className="a-text">{f.text}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint" style={{ padding: 18, margin: 0 }}>
                No on-ledger activity in your projection yet. As the deal progresses, each event you can see appears here.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// Participants & visibility — who is in the room, which custodian signs for them,
// and what the LEDGER lets each of them see. The visibility column is the privacy
// model stated as fact (Daml signatories/observers), not aspiration: it is exactly
// what this demo proves when you open two seats side by side.
const PARTICIPANTS: Array<{ role: keyof typeof custodians; seat: string; sees: string }> = [
  { role: 'gp', seat: 'Advisor / Organizer', sees: 'Deal state, proofs — never sealed bids or elections' },
  { role: 'valuer', seat: 'Independent valuer', sees: 'Its own valuation and anchor hash only' },
  { role: 'lpac', seat: 'LPAC oversight', sees: 'Bid markers, fairness scope — never amounts pre-close' },
  { role: 'buyer', seat: 'Secondary buyer', sees: 'Its own bid and leg — no other bids or elections' },
  { role: 'lpExiting', seat: 'Exiting LP', sees: 'Its own election and cash leg — no peer elections' },
  { role: 'lpRolling', seat: 'Rolling LP', sees: 'Its own election and rolled units — no peer elections' },
];

function ParticipantsPanel() {
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Participants &amp; visibility</h2>
        <span className="ph-meta">enforced by the ledger, not the app</span>
      </div>
      <div className="panel-body flush">
        <table className="data">
          <thead>
            <tr>
              <th>Seat</th>
              <th>Signing custodian</th>
              <th>Sees</th>
            </tr>
          </thead>
          <tbody>
            {PARTICIPANTS.map((p) => (
              <tr key={p.role}>
                <td className="nm">{p.seat}</td>
                <td>{custodians[p.role] ?? '—'}</td>
                <td className="mute">{p.sees}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// A titled action surface for the Valuation / Auction / Settlement tabs: a short
// scaffold note (what the rich build adds) followed by the role's contextual CTA.
function TabActions({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <div className="stack g4">
      <div className="panel">
        <div className="panel-head">
          <h2>{title}</h2>
          <span className="ph-meta">actions</span>
        </div>
        <div className="panel-body">
          <p className="hint" style={{ marginTop: 0 }}>
            {note}
          </p>
        </div>
      </div>
      {children}
    </div>
  );
}
