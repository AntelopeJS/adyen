# adyen

The AntelopeJS module that implements `@antelopejs/interface-payment` on Adyen's Checkout API, published as `@antelopejs/adyen`.

## Layout

- `src/implementations/payment/` implements the interface; `src/config.ts` holds the module config and picks the test or live host.
- `records.ts` stores payments and customers, `ledger.ts` derives a payment's status and totals from its record, and `webhooks.ts` is where Adyen's events change a record.
- `src/test/` holds the suites, compiled with the package and run from `dist/test`. `src/test/antelope.test.ts` is the `antelopeJs.test` config that `ajs module test` reads. `src/test/standin/` is the local HTTP stand-in for Adyen.
- `src/test/standin/fixtures/SOURCES.md` names the Adyen page behind everything the stand-in does. When you change the stand-in, cite the page there.
- `src/test/bench/` compares the HTTP client with `fetch` and with Adyen's own library. Run `pnpm run bench` before you change `http.ts` for one of them.
- `test/renewal-probe/` is a private module the renewal test loads by path. Nothing imports it, so do not delete it as dead code.
- `docs/` and `skills/` ship in the npm package. When a change alters behaviour or config, update the matching doc page and `skills/adyen/SKILL.md`.

## Rules of the money path

- Write the record before calling Adyen, and send the record's identifier as the idempotency key. A payment Adyen knows and the module does not is lost money.
- Read from a webhook only the eight fields Adyen signs. `eventDate`, `reason` and `additionalData` are not among them.
- A state only moves to a higher rank in `ledger.ts`. Webhooks repeat and arrive out of order.

## Versioning

- Every 0.x `@antelopejs/*` range, consumed interfaces included, sits on the newest minor on npm and stops below the next one; every 1.x range uses `~`. The `dependency:ranges` step of `pnpm run checks` enforces it.
- This module implements `@antelopejs/interface-payment`, and a new minor may add functions it has to implement, so move to the next minor only after implementing what it adds.
- `@antelopejs/payment-subscriptions` (a devDependency, loaded by the renewal test) stays on the minor built against the same interface versions as this module.

## Tests

- `pnpm test` builds `dist` once, then runs `ajs module test .` (the `ajs` CLI comes from the `@antelopejs/core` devDependency). The setup starts the stand-in and an in-memory MongoDB 8.0.8, and loads the installed `@antelopejs/payment-subscriptions` for the renewal test. The first run downloads the MongoDB binary, so it needs network access.
- The suites run against the stand-in unless `ADYEN_API_KEY`, `ADYEN_MERCHANT_ACCOUNT`, `ADYEN_HMAC_KEY` and `ADYEN_WEBHOOK_PORT` are all set. CI sets none of them. `docs/5.testing.md` describes the run on a real account, which has not been done yet.

<!-- antelopejs-guardrails:start -->
<!-- Managed by @antelopejs/tooling-configs. `antelopejs-sync` rewrites everything between these markers; write repository-specific guidance outside them. -->

## Guardrails

CI runs `pnpm run checks` in full on every pull request and reports what failed. The commit hook formats and lints the staged files. Locally, check only what you touched, one test file and not the suite, as the [`verify-changes`](.agents/skills/verify-changes/SKILL.md) skill says.

### Comments

Say it in code: a constraint in a type, a lint rule or a test, a public item's contract in TSDoc. Other comments are lint directives naming their rules, `@ts-expect-error <reason>`, `SAFETY: <reason>` above a type assertion, and license or tool directives. A reason states what the code does now.

### Tests

Each test names the wrong implementation it fails on, or is deleted. Drive behaviour through the public interface. An invariant over many files is a lint rule.

### Review

No tool checks these:

- A type guard checks the nested elements and values it claims.
- A no-upward import rule rejects same-tier peers; probe it with an import.
- A finding only an evasion or a patched internal can trigger goes under Attention and never blocks.

### Suppressions

`guardrails.suppressions.json` caps lint directives, `@ts-expect-error`, `SAFETY:` comments and rules a lint config turns off. Over a cap, fix the code or remove another suppression of that kind; only the operator raises a number. After removing suppressions, run `pnpm run suppressions:update` and commit the file.

### Budgets

`guardrails.budgets.json` holds performance budgets, every number a ceiling the tests read. Bring a measurement back under its budget; a pull request that raises one fails `checks` unless a commit message or the pull request body has a `Budget-Raise: <reason>` line.

<!-- antelopejs-guardrails:end -->
