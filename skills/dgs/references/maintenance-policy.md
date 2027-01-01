# Bundled `.d.ts` & `known-libraries.json` Maintenance Policy

This document defines the schema and verification cadence for `references/known-libraries.json` and the bundled `.d.ts` files under `assets/types/`.

## `known-libraries.json` Schema (`schemaVersion: 1`)

Each entry in `libraries` carries:

| Field                  | Type                           | Description                                                                                                                                                                                                                                                 |
| :--------------------- | :----------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | `string`                       | Unique kebab-case identifier (matches `assets/types/<id>.d.ts` when bundled)                                                                                                                                                                                |
| `canonicalNamespace`   | `string`                       | Namespace name under `GoogleAppsScript.Libraries.<CanonicalName>`                                                                                                                                                                                           |
| `userSymbol`           | `string`                       | Default `userSymbol` in `appsscript.json`                                                                                                                                                                                                                   |
| `libraryId`            | `string`                       | Verified GAS `scriptId`                                                                                                                                                                                                                                     |
| `bundledTypes`         | `string \| null`               | Relative path to bundled `.d.ts` inside `skills/dgs/`, or `null` if unbundled                                                                                                                                                                               |
| `sourceRepo`           | `string \| null`               | Upstream GitHub repository URL, or `null` when unavailable                                                                                                                                                                                                  |
| `upstreamVersion`      | `string \| null`               | Upstream reference version or branch (`"1.9.3"`, `"main"`, etc.) used when verifying bundled `.d.ts` (when `sourceRepo` is `null`, refers to the version documented in `notes` and `@version` in the bundled `.d.ts`); `null` when `bundledTypes` is `null` |
| `verifiedAt`           | `string \| null`               | Last verification date (`YYYY-MM-DD`) against TypeScript 7+ and `@types/google-apps-script` 2.x; `null` when `bundledTypes` is `null`                                                                                                                       |
| `category`             | `"gas-native" \| "js-utility"` | Library classification                                                                                                                                                                                                                                      |
| `preferNpmWhenBundled` | `boolean`                      | When `true`, recommend `npm` packages if a bundler is detected                                                                                                                                                                                              |
| `notes`                | `string`                       | Short usage or migration note                                                                                                                                                                                                                               |

## Periodic Verification Criteria

GAS libraries tend to change infrequently, so upstream verification is intentionally **low-frequency and event-driven**:

1. **Routine check cadence**: Review upstream repositories at most **once or twice per year** (no high-frequency polling required).
2. **Event-driven triggers**: Re-verify affected `.d.ts` files whenever any of the following occurs:
   - A major update to `typescript` (7.x+) or `@types/google-apps-script` (2.x+)
   - A user-reported Issue or PR noting missing methods, signature drift, or upstream breaking changes
   - Adding a new bundled library `.d.ts`
3. **Verification checklist**:
   - Confirm `pnpm run test` (`tests/types.spec.ts`) passes both positive typechecks and negative `@ts-expect-error` assertions across all bundled `.d.ts` files.
   - Confirm every bundled `.d.ts` remains strictly ambient (no top-level `import`/`export`, no `declare const`), includes `@scriptId`, and matches `known-libraries.json`.
   - Update `upstreamVersion` and `verifiedAt` (`YYYY-MM-DD`) in `known-libraries.json` when definitions are reviewed or updated.

## Consumer Version Selection

- Bundled `.d.ts` files track the verified baseline documented in `upstreamVersion`, while users are free to select any numbered version returned by `dgs-helper.mjs versions <scriptId>` (defaulting to `latest` when unspecified).
- If a user pins an older or newer upstream version whose API differs from the bundled `.d.ts`, adjust the project's local `<typesDir>/<id>.d.ts` accordingly and verify with `tsc --noEmit`.

## Versioning & SemVer Compatibility Policy (v1.x)

Starting with `v1.0.0`, `ciderjs/dgs` follows Semantic Versioning for its machine-readable contracts:

- **Major (`X.0.0`)**: Breaking changes to machine-readable contracts:
  - Removing or renaming `scripts/dgs-helper.mjs` subcommands or CLI flags, removing or changing the type of existing JSON output fields, or bumping `schemaVersion`
  - Bumping `references/known-libraries.json` `schemaVersion` or removing/changing existing required fields
  - Incompatible changes to the 2-layer `.d.ts` architecture (`GoogleAppsScript.Libraries.<CanonicalName>` + `globals.d.ts`)
- **Minor (`1.X.0`)**: Backward-compatible additions, including new `dgs-helper.mjs` subcommands, optional flags, or optional JSON fields; newly bundled library `.d.ts` files or newly added upstream methods; and workflow expansions in `SKILL.md`
- **Patch (`1.0.X`)**: Bug fixes in `dgs-helper.mjs`, accuracy fixes in bundled `.d.ts` files to match upstream GAS runtime behavior, and wording or guardrail improvements in `SKILL.md` and reference docs
