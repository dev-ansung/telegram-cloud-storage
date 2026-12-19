# Visual guidelines

One visual per concept, only where it beats the paragraph it
replaces. Real screenshots for UI, Markdown tables for matrices,
diagrams for flow and structure. No generated raster art, no
official logos, no invented UI.

## Pre-render, always

**Inline Mermaid does not render in the GitHub mobile app**, so
docs never embed it. Every diagram here is an editable `.svg`
source plus a same-name `.png` rendered at 2x, and the docs embed
the PNG:

```bash
npm i --no-save playwright-core   # not a repo dependency
node scripts/diagrams.mjs         # or: node scripts/diagrams.mjs failover
```

SVGs are self-contained: no scripts, no external references or
fonts, generic `system-ui` stack, and an opaque light card
(`#F8FAFC`, border, rounded corners, transparent outside) so the
same image reads in GitHub light and dark mode.

## Designed for a phone first

A 720px diagram with 14px labels is ~7px text in a 390px phone
column. So:

- Design ~420px wide, vertical, few boxes, two short lines per
  box at most. Titles 15–17px, sublabels ≥12px at design size.
- No title, subtitle, or footnote inside the image — the heading
  above it and the caption below it already say that, in text a
  phone renders at full size. Captions state the takeaway and the
  honest edge; they do not repeat the labels.
- Descriptive alt text that carries the diagram's content, not
  "diagram of X".
- If it does not fit, split it or cut boxes. Never shrink the
  type to fit more in.
- Look at the rendered PNG at phone width, on a dark background,
  before committing. Check arrows actually connect what the
  labels claim — a shared bus line can quietly assert edges that
  do not exist.

## Semantic palette

Text-safe (darkened) variants, used for box border, accent bar,
and title; sublabels stay slate. Color is never the only signal —
the label always says it too.

| Meaning | Accent |
|---|---|
| Data flow / clients | `#2563EB` |
| Coordination (Worker, sessions, claims) | `#7C3AED` |
| Storage (D1, channel, chunks) | `#0F766E` |
| Success / kept | `#15803D` |
| Retry, pending, caution | `#B45309` |
| Failure, root, deleted | `#B91C1C` |
| Neutral | `#475569` |

Rounded rectangles are services and states, dashed outlines are
trust boundaries or loops, exact code state names
(`still_referenced`, `retry_wait`) are set in monospace.

## Ownership: one canonical home per diagram

| Document | Owns | Diagrams |
|---|---|---|
| `README.md` | Product value, screenshots, quick start | Hero, feature grid, screenshots only |
| `DESIGN.md` | Requirements, capacity, architecture, trade-offs | `architecture`, `striping`, `entities` |
| `TECHNICAL.md` | Contracts, schemas, state machines, invariants | `upload-sequence`, `dedup-lifecycle`, `failover`, `cleanup-state` |
| `docs/SETUP.md` | Installation, operations, recovery | `onboarding` |
| `SECURITY.md` | Threat model, trust boundaries, limitations | `trust-boundaries` |
| `CHANGELOG.md` | Version changes | Screenshots only, when useful |

Elsewhere: one sentence and a relative link, not a second copy
of the explanation.

## Accuracy

Source code and tests are authoritative; a diagram is a claim.
Update it in the same change that changes the behavior, and
re-render. In particular, never draw:

- replication or a second copy — one private channel, single
  copy, striping is parallelism, not redundancy;
- "stored once" as an absolute — dedup is global reuse of a live
  referenced chunk, with races, pinned uploads, and unmerged
  history in the text; there are no reference counters;
- synchronous physical deletion — cleanup is async, and a
  `still_referenced` item deleted nothing;
- failover for a rate-limited origin bot, or encryption of file
  chunks (bot credentials and telemetry archives are encrypted;
  chunks are not — that sentence belongs in SECURITY context,
  not pitch material);
- a setup order the wizard does not run (Telegram is verified
  before billable Cloudflare resources), or capacity/throughput
  numbers nobody measured. Label examples as examples, with
  their assumptions in the caption.
