# Continuum — Contract ↔ UI ↔ Role map (authoritative, grounded in deployed Daml)

**Date:** 2026-07-10 · **Updated 2026-08-05** for the real sealed-bid auction (contracts v1.2.x: commit→seal→attest→reveal→SelectLead; `SetClearing` deleted, `AuctionCertificate` now gp+lpac-signed and unforgeable) · Source of truth: `continuum-daml/contracts/daml/Continuum/*.daml` (deployed on 5N devnet)
+ the proven flows in `app/scripts/{seed,close-minimal}.ts` and `app/web/src/lib/ops.ts`.
Purpose: lock what each ROLE's UI may do, mapped 1:1 to a real deployed template/choice, BEFORE the redesign.
No UI action exists that isn't a real on-ledger command here.

## Party model (who is a distinct login)

Distinct parties the demo needs as **separate role logins**: `gp` (Advisor/Organizer), `buyer`,
`lpExiting`, `lpRolling`, `lpac`. The seed already allocates `gp/buyer/lp/lpac` on devnet
(namespaced `::1220a14c…acf8`); add `lpRolling` + (optionally) a distinct `valuationAgent`/`fairnessProvider`.
**Open decision (needs owner):** the current `close-minimal.ts` collapses `vehicle=oldFund=valuationAgent=fairnessProvider=lpac` onto `gp` for the backstage antecedent docs. For a credible per-role demo, at minimum `lpac` must be a DISTINCT party (it signs `LPACConsent` and its recusal gate is the governance story). Valuation/fairness can stay gp-signed (declared limitation) or use a distinct agent — decide in the spec.

---

## Deployed templates + choices (the whole surface)

| Template | Signatory | Observers | Choices (controller) |
|---|---|---|---|
| `ContinuationDeal` {gp,vehicle,oldFund,lpac,regulator,room,fund,cv,dealId,asset,refNav,electionDeadline,clearingPrice,gpCommitment,carryCrystallized,stage} | gp,vehicle | room, regulator | `Break`(gp), `OpenBidding{bidDeadline,finalists,minBids}`(gp), `ApplyAuctionResult{certCid}`(gp), `RecordConsent`(**lpac**, gated on `LeadSelected`), `OpenElections`(gp), `Close{basisCid,legExecs,burns,fairnessHash}`(gp). **`SetClearing` is deleted** — the price reaches the deal only via a certificate |
| `Solicitation` {gp,lpac,dealId,bidDeadline,finalists,minBids} | gp | lpac, finalists | `FileBid{buyer,commitHash}`(buyer, pre-deadline), `CloseBidding{markerCids}`(gp, post-deadline, ≥minBids) |
| `SealedBid` {gp,buyer,dealId,pctOfNav,capacity,**salt**} | **buyer only** | — | `Withdraw`(buyer), `Reveal{inviteCid}`(buyer) — checks the salted commitment. `ensure buyer /= gp` |
| `BidFiled` {gp,lpac,buyer,dealId,commitHash,filedAt} | buyer | gp, lpac | (marker: GP+LPAC see THAT a bid exists + a salted commitment to its contents) |
| `BookSealProposal` {gp,lpac,dealId,sealedRoster} | gp | lpac | `AttestSeal`(lpac) → `SealedBook` + `BookAttestation` + per-buyer `RevealInvite`s; `RejectSeal{reason}`(lpac) |
| `SealedBook` / `BookAttestation` {gp,lpac,dealId,sealedRoster} | **gp+lpac** | — | `SelectLead{revealedCids,leadCid,justification}`(gp) on `SealedBook` — consuming, price READ off the lead bid |
| `RevealInvite` {gp,lpac,buyer,dealId,commitHash} | gp,lpac | buyer | `ConsumeInvite`(buyer, via `Reveal`) |
| `RevealedBid` {gp,buyer,dealId,pctOfNav,capacity,revealedAt} | buyer | **gp only** (not lpac) | — |
| `AuctionCertificate` {gp,lpac,dealId,clearingPct,leadBuyer,bidCount,bidLow,bidHigh,leadWasHighest,justification,bidTabulationHash,selectedAt} | **gp+lpac** | — | creatable ONLY inside `SelectLead` — a bare create by either party fails authorization |
| `AllocationTicket` {gp,lpac,dealId} | gp+lpac | — | `Allocate{certCid,revealedCids,included,sellNav,exclusionNote}`(gp) — one-shot, uniform price → `BuyerAllocation`s |
| `LPElection` {lp,dealId,positionNav,rollNav,sellNav,disclosureHash} | **lp only** | — | `Amend{newRoll,newSell}`(lp). `ensure rollNav+sellNav==positionNav` |
| `ElectionFiled` {lp,gp,dealId} | lp | gp | (marker) |
| `LPACConsentRequest` {gp,lpac,dealId,memberRoster,recusals} | gp | lpac | `Grant{bookCid}`(lpac) — recusal check reads the gp+lpac-signed `BookAttestation` roster (a caller can no longer prune the bidder list) → `LPACConsent` |
| `LPACConsent` {gp,lpac,dealId,recusals,granted} | lpac | gp | — |
| `ValuationReport` {agent,gp,dealId,navLow,navHigh,asOfDate,contentHash} | agent (≠gp) | gp (disclosed) | — |
| `FairnessOpinion` {provider,gp,lpac,dealId,fairLow,fairHigh,opinionDate,contentHash} | provider | — | — |
| `PurchaseAgreement` {oldFund,vehicle,dealId,price,refNav,clearingPct,asOfDate} | oldFund,vehicle | — | — |
| `IssuanceBasis` {gp,…refs} | gp | — | the antecedent gate `Close` validates |
| `RegistryHolding` {admin,owner,instId,amount,locked,meta_} | admin | owner | (mock-USDC / CV units / asset) |
| `RegistryAllocationFactory` {admin} | admin | — | `AllocationFactory_Allocate` / `_PublicFetch` (interface) |
| `SettlementReceipt` {gp,…,dealId,totalUnits,clearingPct} | gp | room | post-close proof |
| `FairnessDisclosure` | gp | regulator/room | scoped oversight window |

---

## Per-role UI (only real commands; `actAs` = the logged-in role's party)

### 🟦 Advisor / Organizer (`gp`) — runs the deal
| UI action | Command | Stage gate |
|---|---|---|
| Open closing room | create `ContinuationDeal` (`createDeal`) | created at `Setup` |
| Open bidding window | `OpenBidding{bidDeadline,finalists,minBids}` — the competition commitment is fixed BEFORE any bid exists | `Setup` → `Bidding` |
| Close bidding | `CloseBidding{markerCids}` on the `Solicitation` | post-deadline, ≥ `minBids` markers |
| Select lead | `SelectLead{revealedCids,leadCid,justification}` on the `SealedBook` — `clearingPct` is READ off the lead's revealed bid, never typed; a non-highest lead requires a justification | after LPAC `AttestSeal` + buyer reveals |
| Apply auction result | `ApplyAuctionResult{certCid}` — the price reaches the deal only via the certificate | `Bidding` → `LeadSelected` |
| (backstage) publish valuation / fairness / PSA / IssuanceBasis | create `ValuationReport`,`FairnessOpinion`,`PurchaseAgreement`,`IssuanceBasis` | before Close |
| Open elections | `OpenElections` | needs `Consented` + clearing set → `Electing` |
| **Close — all at once** | `Close{basisCid,legExecs,burns,fairnessHash}` (multi-actAs gp+buyer+lp, disclosedContracts) | → `Closed` |
| reads | deal stage, room contracts, allocation, receipts | |

### 🟩 Secondary Buyer (`buyer`) — bids, buys units
| UI action | Command |
|---|---|
| Submit sealed bid | ONE transaction: create `SealedBid{gp,buyer,dealId,pctOfNav,capacity,salt}` (peer+GP-blind) + `FileBid{buyer,commitHash}` on the `Solicitation` — the marker carries a salted commitment, so a bid cannot later be substituted |
| Withdraw bid | `Withdraw` on own `SealedBid` |
| Reveal (post-deadline) | `Reveal{inviteCid}` on own `SealedBid` against own `RevealInvite` — checked against the pre-deadline commitment; discloses the bid to the GP only |
| reads | own `SealedBid`, own `RevealInvite`, deal overview, own units `RegistryHolding` post-close |

### 🟨 Investor — Exiting LP (`lpExiting`) / Rolling LP (`lpRolling`)
| UI action | Command |
|---|---|
| Elect (sell / roll / split) | create `LPElection{lp,dealId,positionNav,rollNav,sellNav,disclosureHash}` (peer-blind). Exiting: `sellNav=positionNav,rollNav=0`. Rolling: `rollNav=positionNav,sellNav=0`. + create `ElectionFiled` marker |
| Amend election | `Amend{newRoll,newSell}` on own `LPElection` |
| reads | own election, deal overview, own post-close holding (units if rolled / USDC if sold) |

### 🟧 Oversight — LPAC (`lpac`) — verifies fairness
| UI action | Command |
|---|---|
| Attest the sealed book | `AttestSeal` on `BookSealProposal` — the lpac observes every `BidFiled`, so its client CAN verify "this roster is the whole book" against its own ACS before signing (that verification is client-side; the ledger records the signature) |
| Record consent on the deal | `RecordConsent` — gated on `LeadSelected`, so the LPAC waives conflicts against a KNOWN lead and price |
| Grant conflict waiver | `Grant{bookCid}` on `LPACConsentRequest` — **on-ledger recusal check** vs the gp+lpac-signed `BookAttestation` roster |
| reads | `BidFiled` markers (observer), `AuctionCertificate` (signatory — count, spread, `leadWasHighest`, justification), `BookAttestation`, `LPACConsent`, `SettlementReceipt`, `FairnessDisclosure`. **NOT `RevealedBid`** — the oversight body gets the conflict package, never the bid tape |

---

## Privacy per role (real Canton projection — the money shot)
- Buyer A cannot see Buyer B's `SealedBid` (no observers) — ever, before or after the close. The GP can't see bid contents until the buyer `Reveal`s AFTER the deadline (commit–reveal: the pre-deadline `BidFiled` marker carries only a salted hash); revealed bids are observed by the GP only, never by rival bidders or the LPAC.
- No LP sees another LP's `LPElection` (no observers). GP sees only `ElectionFiled` markers, not amounts, until `Close`.
- LPAC sees `BidFiled` markers (THAT a bid exists) for the recusal gate, never bid contents.
- Each role tab querying its own party's ACS shows a genuinely different contract set — that's the demo, not a sim.

## Honest limits (state these; don't paper over them)
- The ledger can require a `justification` to be **non-empty**, not honest. What it guarantees is that the justification, the anonymized spread (`bidLow`/`bidHigh`) and `leadWasHighest=false` are permanently co-signed by the LPAC on the certificate and reviewable after the fact.
- **Book completeness is attested, not proven.** `CloseBidding` takes a GP-supplied list of `BidFiled` markers, and Daml cannot enumerate the ACS inside a choice, so the ledger cannot verify the list is every marker for the deal. The control is the LPAC: it observes every `BidFiled` independently and `AttestSeal` is its on-ledger signature that the roster IS the whole book (the LPAC client performs that comparison and refuses to sign a pruned roster). State it as: *the ledger proves no bid in the attested book was altered, substituted, or priced by the GP; that the book is complete is attested on-ledger by the LPAC, which independently observes every filed bid and refuses to sign a pruned roster — mirroring the real-world process, where the sponsor controls who is solicited and the LPAC provides the oversight.* Note the deeper point: even a perfect completeness proof would not remove GP control, because the GP chooses `finalists` in the first place. Roadmap: making `FileBid` accumulate the roster into `Solicitation` state would close the omission gap by construction (no list parameter left to prune).
- A finalist who never reveals can be excluded after `revealDeadline`, but **only** by handing in its unconsumed `RevealInvite`. Since `Reveal` consumes the invite, a revealed bidder has none — so the GP cannot use exclusion to drop a price it dislikes. Only silence can be excluded, never a bid.
- `Allocate.sellNav` is still caller-supplied — an on-ledger election tally is pending, so conservation of the sell pool is checked against a number the GP asserts.
- No SEC-compliance claim: the adviser-led-secondaries rule was vacated (5th Cir., June 2024); fairness opinions are market practice, not law (see Deal.daml's own note).
