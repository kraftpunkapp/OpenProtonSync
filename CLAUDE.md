# CLAUDE.md

Personal fork of OpenProtonSync. See [AGENTS.md](AGENTS.md) for code style and layout
(its "no test suite" note is outdated).

## Commands

- Tests: `bun test`, **from the repository root only** (the preload isolates directories and the keychain).
  One upstream Windows-path test in `src/sync/exclusions.test.ts` fails on macOS.
- Before committing: `make pre-commit`. Build: `make build` (restore `src/dashboard/assets/styles.css` if only
  the build touched it).

## Safety

- Never run the binary, `make run` or `make dev` against the real configuration or Proton account during
  development: use temporary `HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME`.
- Never enter or ask for a Proton password or 2FA code.
- This code decides what gets deleted. When in doubt, keep the file; add a test with the fake Drive
  (`src/test/fakeDrive.ts`) before changing deletion, conflict or mode logic.
- Never delete on Drive for an `upload_add` mapping.
- Ask before pushing. Do not commit `docs/superpowers/` (local notes with personal paths).

## Dashboard

Every visible string goes through `src/dashboard/i18n` (`en.ts` and `fr.ts`).
