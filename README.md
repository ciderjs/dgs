# dgs — Agent Skill for Google Apps Script Library Types

[![skills.sh](https://skills.sh/b/ciderjs/dgs)](https://skills.sh/ciderjs/dgs)
![GitHub package.json version](https://img.shields.io/github/package-json/v/ciderjs/dgs)

**dgs** is an Agent Skill that manages external Google Apps Script (GAS) libraries in `appsscript.json` and generates/wires global namespace `.d.ts` files for local TypeScript (`clasp`) projects.

## Why an Agent Skill?

- **Covers both popular GAS-native libraries and private libraries**: Ships with verified `.d.ts` files for high-demand GAS libraries (such as `OAuth2` and `Parser`), and guides your AI coding agent to generate accurate `.d.ts` files for any public or private `scriptId` library.
- **Zero triple-slash directives**: Separates library definitions (`GoogleAppsScript.Libraries.<Name>`) from `userSymbol` global bindings (`globals.d.ts`), synced directly from `appsscript.json` and loaded via `tsconfig.json`.
- **Bundler-aware**: Reminds you to bundle npm packages (`dayjs`, `lodash`, etc.) when using Vite/Rolldown/esbuild, focusing GAS libraries on GAS-native (`OAuth2`, `FirestoreApp`, `cheeriogs`, `ImgApp`, `BetterLog`) and internal shared libraries.

## Installation

Install directly into your AI coding agent (Claude Code, Cursor, Antigravity, Codex, etc.) from this repository:

```bash
# Example using skills CLI
npx skills add ciderjs/dgs
```

Or copy `skills/dgs/` into your agent's skills folder (e.g., `.agents/skills/dgs/` or `~/.gemini/antigravity/skills/dgs/`).

## Usage Examples

Ask your AI agent in a `clasp` + TypeScript project:

- *"Add the GAS OAuth2 library and set up TypeScript types for it."*
- *"I added a private GAS library (`scriptId: ...`) to `appsscript.json`. Generate its `.d.ts` and register its global namespace."*
- *"Sync `types/dgs/globals.d.ts` after renaming `userSymbol` in `appsscript.json`."*

## Architecture

```text
types/dgs/
├── oauth2.d.ts    # Ambient definition under GoogleAppsScript.Libraries.OAuth2
└── globals.d.ts   # Auto-generated from appsscript.json (declare const <userSymbol>)
```

- **No top-level `import`/`export`** in `types/dgs/*.d.ts` so TypeScript treats them as ambient global declarations.
- **Scoped to server-side GAS `tsconfig`** so browser frontend code never sees GAS-only globals.
- **Verified with `tsc --noEmit`** on every run.

## License

MIT
