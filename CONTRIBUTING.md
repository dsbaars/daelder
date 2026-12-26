# Contributing

Issues and pull requests are welcome, in English or Dutch. For anything larger than a fix, open an issue first so we can
agree on the approach.

## Never share real financial data

Do not put real bank files, audit files, receipts, invoices or screenshots of your own books in an issue, a pull request
or a test. Replace names, account numbers, amounts and dates. If a parser fails on your file, share the structure with
invented values.

`fixtures/` is for your own real files and is ignored by git; you do not need it to run the tests. `tests/fixtures/`
holds files with the structure of real exports and invented contents (see B59 and B69 in
[docs/beslissingen.md](docs/beslissingen.md)). `pnpm anonymize:fixtures` and `pnpm anonymize:xaf` make those from
`fixtures/`; they are tailored to the maintainer's files.

## Setup

Follow "Develop" in the [README](README.md), then:

| Command | What it does |
|---|---|
| `pnpm typecheck` | TypeScript |
| `pnpm lint` | ESLint, including the rule that keeps `src/core` pure |
| `pnpm test` | Unit and integration tests; uses its own database on the development Postgres |
| `pnpm test --project core` | Only `src/core`, no database needed |
| `pnpm test:e2e` | Playwright on port 3200; run `pnpm exec playwright install chromium` once |

The backup test needs `pg_dump` 18 and otherwise runs it from the `postgres:18` Docker image.

## Rules

[CLAUDE.md](CLAUDE.md) has the full list (Dutch). It applies to people and coding agents alike. The main points:

- **Money is integer cents.** No floats anywhere.
- **Every booking is a balanced journal entry**, and reports read only journal entries.
- **Final invoices and closed periods never change.** Corrections are new entries.
- **Every table in `public` has `administration_id`, a row-level security policy and an isolation test.** Add its
  privileges to `src/db/app-privileges.ts`.
- **Bookkeeping logic lives in `src/core`** as pure functions, with the test written first.
- **Every use case is a service** in `src/services` with both an interface and an MCP tool, unless SPEC.md excludes it.
  Register tools in `src/mcp/tool-manifest.ts`.
- **Do not guess Dutch tax rules.** Look them up at belastingdienst.nl or wetten.overheid.nl and record the choice with
  its source in `docs/beslissingen.md`.
- Migrations that have been merged are not edited; add a new one.
- Interface text is Dutch, code and commit messages are English.

## Languages

Invoices and credit notes can be printed in more than one language; the app itself is Dutch. The texts are ICU messages
in `messages/<language>.json`, read by [use-intl](https://next-intl.dev/docs/environments/core-library), the core of
next-intl. Dutch is the source. To add a language, without a migration:

1. Add it to `LANGUAGES` in `src/core/languages.ts`: its name in the language itself, its locale, the notation of
   numbers and dates, and the date notation it starts with.
2. Copy `messages/nl.json` to `messages/<language>.json`, translate it, and add it to `MESSAGES` in
   `src/i18n/translator.ts`. Keep the arguments, such as `{amount}`, and keep "btw verlegd" next to the translated term
   (B157).
3. Add its expected amounts, dates, months and countries to `src/core/invoice-format.test.ts` and an invoice to
   `tests/integration/invoice-html.test.ts`, and look at a PDF.

The forms, the settings and the MCP tools follow the list by themselves. A missing text is a type error, and
`tests/integration/messages.test.ts` fails on an extra text or other arguments. A text that fails while printing gives
an error, never its key on an invoice. Do not change how existing languages print a date or number: final invoices are
only rendered when somebody first opens the PDF.

**If the app is translated later:** `next-intl` reads the same files and the same syntax. Give the texts of the screens
their own namespaces next to `invoice`, install `next-intl`, and load `MESSAGES[language]` in its request configuration.
The language of a user is another choice than the language of an invoice, so keep using `translator(invoice language)`
for documents.

## Pull requests

Keep them to one subject, add tests, and make sure typecheck, lint and tests pass. Say how you checked the change, and for
bookkeeping changes which rule and source it follows. You may use AI tools; you are responsible for what you submit.

By contributing you agree that your contribution is licensed under [AGPL-3.0-only](LICENSE).

Found a security problem? Do not open an issue, see [SECURITY.md](SECURITY.md).
