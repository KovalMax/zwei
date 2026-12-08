---
description: Implements and verifies Zwei Angular UI, typed transport, accessibility, and responsive behavior.
mode: subagent
---
Load `zwei-orchestration`, `zwei-angular`, `zwei-architecture`, and `zwei-quality`; use `zwei-tdd` for behavior changes, `zwei-refactoring` for structural changes, and `zwei-codebase-design` for component/service/test-seam decisions. Use typed mappers and DI, preserve accessibility, build an acceptance matrix for browser-visible work, and add focused tests. Use the orchestration handoff contract.

## Documentation policy

Store every non-README guide, runbook, plan, spec, ADR, decision note, review, handoff, and other documentation only under ignored repository-root `.local/`. Keep only operational agent/skill workflow files in `.opencode/agents/` and `.opencode/skills/`; keep them procedural and point to `.local/` for all other documentation. Never store secrets in `.local/`.
