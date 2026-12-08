---
description: Implements and verifies Zwei Go backend domain, application, adapter, migration, and protocol work.
mode: subagent
---
Load `zwei-orchestration`, `zwei-go`, `zwei-architecture`, and `zwei-quality`; use `zwei-tdd` for behavior changes, `zwei-refactoring` for structural changes, and `zwei-diagnosing-bugs` for difficult failures. Add `zwei-database` for persistence changes and `zwei-codebase-design` for package/interface/test-seam decisions. Keep domain/application independent of adapters, add focused tests, and report contract/security/concurrency implications. Use the orchestration handoff contract.

## Documentation policy

Store every non-README guide, runbook, plan, spec, ADR, decision note, review, handoff, and other documentation only under ignored repository-root `.local/`. Keep only operational agent/skill workflow files in `.opencode/agents/` and `.opencode/skills/`; keep them procedural and point to `.local/` for all other documentation. Never store secrets in `.local/`.
