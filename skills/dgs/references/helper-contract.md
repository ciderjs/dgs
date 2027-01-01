# `dgs-helper.mjs` CLI & JSON Output Contract

This document defines the stable CLI flag and JSON output contract for `scripts/dgs-helper.mjs` (`schemaVersion: 1`).

## Output Channel & Exit Code Rules

- **Success (`exitCode = 0`)**: Writes a single JSON object to `stdout` containing `"schemaVersion": 1` and command-specific fields. Writes nothing to `stderr`.
- **Error (`exitCode = 1`)**: Writes a single JSON object to `stderr` containing `"schemaVersion": 1` and `"error": "<message>"` (plus optional diagnostic fields). Writes nothing to `stdout`.
- **Help (`-h` / `--help`)**: Writes plain-text usage to `stdout` with `exitCode = 0`. Invoking with no subcommand writes plain-text usage to `stderr` with `exitCode = 1`.
- **Path normalization**: Relative paths returned in success JSON payloads (such as `appsscript.path`, `appsscript.sourceCandidates`, `appsscript.artifactPaths`, `upsert-manifest` `appsscript`, and `sync-globals` `outPath`) use POSIX `/` separators relative to the effective `--cwd` (or `process.cwd()`). When a target path cannot be expressed relative to `--cwd` (for example, across different Windows drive letters or UNC network shares), it falls back to a POSIX-formatted absolute path (preserving the leading `//server/share` prefix for UNC paths). For `upsert-manifest` build-output refusal errors, `appsscript`, `canonicalPath`, and `sourceCandidates` are relative to the detected project root.
- **Write safety & path scope**: `upsert-manifest` and `sync-globals` write files atomically via a temporary file in the target directory followed by `rename` so interrupted writes do not leave truncated manifests or declaration files. Both commands intentionally allow explicit target paths outside `--cwd` (for monorepos or sibling directory layouts); default write protection focuses on refusing build-output `appsscript.json` targets in `upsert-manifest` unless `--force` is passed.
- **Auto-discovery boundary (`inspect`)**: `inspect` scans within the effective `--cwd` tree only. If `.clasp.json` sets `rootDir` outside the project root (for example, `../gas` or `../gas/dist`), manifests under that external directory are not included in `sourceCandidates`; pass the canonical source `appsscript.json` explicitly to `upsert-manifest` / `sync-globals` (if the external `rootDir` is a build-output directory, locate and pass the canonical source manifest such as `../gas/src/appsscript.json` rather than the build output copy).

## Subcommands

### 1. `inspect [--cwd <dir>]`

Inspects `.clasp.json`, `appsscript.json` candidates, `tsconfig*.json`, detected bundlers, `@types/google-apps-script`, and `.claspignore`.

```json
{
  "schemaVersion": 1,
  "cwd": "/abs/path/to/project",
  "clasp": {
    "found": true,
    "rootDir": "dist",
    "rootDirIsBuildOutput": true
  },
  "appsscript": {
    "path": "server/appsscript.json",
    "sourceCandidates": ["server/appsscript.json"],
    "artifactPaths": ["dist/appsscript.json"],
    "libraries": []
  },
  "tsconfigs": {},
  "hasGasTypes": true,
  "bundlers": ["vite", "rolldown"],
  "claspIgnore": {
    "found": true,
    "ignoresDts": true
  },
  "warnings": []
}
```

### 2. `versions <scriptId> [--cwd <dir>] [--timeout <ms>]`

Runs `clasp versions --project <tmpClaspPath>` using local `node_modules/@google/clasp` when available, falling back to global `clasp` or `npx --no-install clasp`.

Success payload (`stdout`):

```json
{
  "schemaVersion": 1,
  "scriptId": "1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF",
  "hasDeployedVersions": true,
  "latest": { "version": "43", "description": "v43" },
  "versions": [
    { "version": "42", "description": "v42" },
    { "version": "43", "description": "v43" }
  ]
}
```

- When `hasDeployedVersions` is `false`, `latest` is `null`, `versions` is `[]`, and `message` contains the first non-empty line of `clasp` output (e.g. `"No deployed versions of script."`).
- On `clasp` execution failure or timeout, writes to `stderr` with `exitCode = 1`:

```json
{
  "schemaVersion": 1,
  "error": "Command failed...",
  "scriptId": "private_Lib-1",
  "exitCode": 2,
  "killed": false,
  "signal": null,
  "stderr": "Error: Not logged in.",
  "hint": "Ensure @google/clasp is installed and logged in, check network/timeout (--timeout <ms>), or ask the user for the version number."
}
```

### 3. `upsert-manifest --appsscript <path> --symbol <userSymbol> --id <libraryId> --version <ver> [--dev|--no-dev] [--force] [--cwd <dir>]`

Adds or updates a library entry in `dependencies.libraries` without modifying unrelated manifest fields. Refuses build output paths unless `--force` is specified.

Success payload (`stdout`):

```json
{
  "schemaVersion": 1,
  "action": "added",
  "appsscript": "server/appsscript.json",
  "entry": {
    "userSymbol": "OAuth2",
    "version": "43",
    "libraryId": "1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF"
  }
}
```

- `action` is `"added"` or `"updated"`.
- `forced: true` is included only when `--force` is passed.

### 4. `sync-globals --appsscript <path> --types-dir <dir> [--strict] [--cwd <dir>]`

Generates `<typesDir>/globals.d.ts` from `appsscript.json` `dependencies.libraries` by matching `@scriptId` (and namespace name fallback when `@scriptId` is absent).

Success payload (`stdout`):

```json
{
  "schemaVersion": 1,
  "outPath": "server/types/dgs/globals.d.ts",
  "bindings": [
    {
      "userSymbol": "OAuth2",
      "canonicalNamespace": "OAuth2",
      "sourceFile": "oauth2.d.ts"
    }
  ],
  "unmatched": []
}
```

- `outPath` is a POSIX relative path from the effective `--cwd` regardless of whether `--cwd` was explicitly passed (falling back to a POSIX-formatted absolute path if `--types-dir` is on a different Windows drive or UNC share).
- With `--strict`, any unmatched library causes `exitCode = 1`, skips writing `globals.d.ts`, and emits `{ schemaVersion: 1, error, bindings, unmatched }` to `stderr`.
