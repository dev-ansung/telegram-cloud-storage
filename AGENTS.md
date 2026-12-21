# AGENTS.md

Instructions for anyone — human or agent — changing this repo.

## Documentation: concept first

- Name the pattern before explaining it; use standard terminology
  accurately. Headings and diagram titles should tell the design to
  an experienced engineer scanning them alone (e.g. "Content-addressed
  deduplication, derived references", not "Deduplication").
- Explain implementation-specific differences, not textbook
  fundamentals — especially where a pattern stops being the textbook.
- Prefer diagrams for relationships, tables for comparisons,
  pseudocode for algorithms. Reuse existing visuals; revise only when
  inaccurate or redundant. Phone-first, real alt text, no inline
  Mermaid (the GitHub mobile app does not render it) — see
  `docs/diagrams/visual-guidelines.md`.
- One canonical explanation per concept; summarize and link elsewhere.
  README = value and quick start, DESIGN = patterns and trade-offs,
  TECHNICAL = contracts and invariants, docs/SETUP = operations,
  SECURITY = trust boundaries, CHANGELOG = per-version changes.
- Preserve API contracts, defaults, commands, invariants, caveats,
  and operational instructions. TECHNICAL.md section numbers are
  cited from code comments; do not renumber them casually.
- Distinguish guarantees, best-effort behavior, hypothetical
  estimates, and measured results. This project has no load benchmarks;
  capacity numbers are labelled arithmetic, except D1 rows written
  and per-invocation queries, which regression tests count exactly
  (row model validated against local workerd D1, not live).
- Never imply replication, exactly-once physical writes, global rate
  limiting or backpressure, formal saga orchestration, stored
  reference counters, or file encryption unless verified in code.
  File chunks are not encrypted; state it plainly wherever it belongs,
  README limitations included.
- Never defensive or apologetic. Limitations are spec, stated once,
  confidently, with the reason or the workaround — no hedging piles,
  no honesty boxes, no apologizing for scope decisions.
- Every line must be true and needed by a repo visitor. Source and
  tests are authoritative; verify a claim against code before writing it.

## Code

- No code file over 300 lines. When a file hits the cap, discuss the
  refactoring options with the maintainer before splitting it.
- Keep designs simple; prefer off-the-shelf packages to new machinery.
- UI: senior-UX bar — one primary action per view, labels in the
  user's words, progressive disclosure, quiet secondary/destructive
  actions. If a control's purpose is not obvious at a glance, fix the
  label, placement, or prominence.
- `npm run check` (lint, typecheck, web freshness, tests) must pass.
- No secrets in the repo, ever: no real tokens, keys, chat IDs,
  account IDs, or deployment-specific config. Templates stay generic.
