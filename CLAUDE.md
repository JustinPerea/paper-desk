# paper-desk

Public repo: eve Builder Challenge entry. Read `README.md` for what the code does and `implementation-notes.md` for decisions and arXiv HTML quirks. `ARCHITECTURE.md` says how the parts connect and what has broken before.

## Commands

```bash
npm ci --ignore-scripts
npm test          # node:test via tsx, offline (see below)
npm run typecheck
```

`npm test` loads `test/support/offline.ts` first, which refuses every connection except loopback and removes the model keys. A bare `node --test <file>` skips it; run one file with `node --import tsx --import ./test/support/offline.ts --test test/<file>.test.ts`. Tests start Python only through `runPython` in `test/support/python.ts` (`test/offline.test.ts` fails otherwise).

## Rules

- This repo is public. Nothing private goes in: no personal notes, no local paths, no content from private repos, no keys.
- Fixture papers must be CC BY (or another license that allows redistribution). Check the license on the arXiv abstract page and list title, authors and license in `test/fixtures/README.md`.
- The verifier is the safety boundary. A model-written field is never trusted to vouch for itself (the paper identity comes from the parsed page, not the record).
- Pin exact dependency versions in `package.json` and install from the lockfile; never let `npx` fetch a package that isn't in local `node_modules`.
- Night records merge into `nights/` without a human step, only when `publish_night`'s checks pass (Justin's choice, 2026-11-26). Nothing goes to X, YouTube or any other outside service without Justin's approval; he posts those himself.
- Keep `implementation-notes.md` current during non-trivial work.
