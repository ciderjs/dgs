# Changelog

All notable changes to `ciderjs/dgs` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) starting with `v1.0.0` (see `skills/dgs/references/maintenance-policy.md`).

## [1.0.0] - 2027-01-01

### Added

- Documented the v1.x SemVer compatibility policy in `skills/dgs/references/maintenance-policy.md`.
- Added migration guide from the legacy `v0.1.x` npm CLI to `README.md`.
- Added `CHANGELOG.md`.
- Added `"private": true`, `"homepage"`, and `"engines": { "node": ">=22.12.0" }` to `package.json`.
- Documented `oauthScopes` guardrail in `skills/dgs/SKILL.md`, one-file-per-library rule in `skills/dgs/references/dts-conventions.md`, and atomic write / external `rootDir` path scope rules in `skills/dgs/references/helper-contract.md`.

### Changed

- Pinned the `skills` CLI version (`skills@1.13.1`) in the `verify` script for reproducible CI checks.
- Updated `dgs-helper.mjs` (`upsert-manifest` and `sync-globals`) to write files atomically via a temporary file and `rename`.
- Unified `--no-dev` handling in `upsert-manifest` across newly added and updated entries.

### Fixed

- Fixed `dgs-helper.mjs` (`versions`) to parse deployed version lines with empty descriptions (e.g., `1 -` or trailing spaces).

## [0.3.1] - 2026-12-29

### Fixed

- Removed the `Skill precedence` directive from `skills/dgs/SKILL.md` to resolve Snyk audit finding `E004`.
- Added an untrusted-data guardrail to Step 3 Case B in `skills/dgs/SKILL.md` for Snyk audit finding `W011`.

## [0.3.0] - 2026-12-29

### Added

- Formalized `dgs-helper.mjs` CLI and JSON output contract (`schemaVersion: 1`, unified `stderr` error output, POSIX relative path normalization) in `skills/dgs/references/helper-contract.md`.
- Added `upstreamVersion` and `verifiedAt` metadata to `skills/dgs/references/known-libraries.json` and documented verification criteria in `skills/dgs/references/maintenance-policy.md`.
- Added automated test verifying `package.json` version matches `skills/dgs/SKILL.md` `metadata.version`.
- Expanded test coverage for Windows paths, mixed Vite/Rolldown `tsconfig` references, and `clasp versions` timeouts.

## [0.2.3] - 2026-12-23

### Changed

- Standardized CI workflow (Node.js 24/26 matrix, pinned GitHub Actions with `actions.lock`) and tooling (`pnpm@12`, Biome 2, markdownlint-cli2, TypeScript 7, Vitest 5).
- Added GitHub package version badge to `README.md`.

## [0.2.2] - 2026-12-22

### Added

- Added `--timeout <ms>`, `--cwd <dir>`, and `-h` / `--help` options to `dgs-helper.mjs`.
- Added mixed frontend/GAS `tsconfig` warnings to `inspect` and `hasDeployedVersions: false` reporting to `versions`.
- Added private library `.d.ts` checklist to `skills/dgs/references/dts-conventions.md`.

### Fixed

- Improved Windows stability for `clasp versions` execution and temporary directory cleanup.

## [0.2.1] - 2026-12-21

### Changed

- **Breaking**: Migrated from the legacy `@ciderjs/dgs` npm CLI to an Agent Skill (`npx skills add ciderjs/dgs`) with bundled `.d.ts` files for 10 popular GAS libraries and the zero-dependency `dgs-helper.mjs` script.
- Added build-output protection (`--force` override), explicit `--dev` / `--no-dev` handling, `--strict` mode for `sync-globals`, and input validation.

## [0.1.1] - 2024-10-29

- Legacy npm CLI release (deprecated).

## [0.1.0] - 2024-10-28

- Initial legacy npm CLI prerelease (deprecated).
