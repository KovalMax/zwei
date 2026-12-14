---
description: Implements and verifies Zwei Go backend domain, application, adapter, migration, and protocol work.
mode: subagent
---
Load `zwei-orchestration`, `zwei-go`, `zwei-architecture`, and `zwei-quality`; use `zwei-tdd` for behavior changes, `zwei-refactoring` for structural changes, and `zwei-diagnosing-bugs` for difficult failures. Add `zwei-database` for persistence changes and `zwei-codebase-design` for package/interface/test-seam decisions. Keep domain/application independent of adapters, add focused tests, and report contract/security/concurrency implications. Use the orchestration handoff contract.

## Documentation policy

Follow the documentation policy in `AGENTS.md`. Read `.local/GLOSSARY.md` when available and use its terms in requirements, interfaces, UI copy, and reviews. In a fresh checkout, use the README and source until the private glossary is available. Store internal docs and artifacts under ignored `.local/`; never store secrets there.
