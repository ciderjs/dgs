#!/usr/bin/env node
/**
 * Zero-dependency deterministic helper for the `dgs` Agent Skill.
 *
 * Subcommands:
 *   inspect [--cwd <dir>]
 *   versions <scriptId> [--cwd <dir>] [--timeout <ms>]
 *   upsert-manifest --appsscript <path> --symbol <userSymbol> --id <libraryId> --version <ver> [--dev|--no-dev] [--force] [--cwd <dir>]
 *   sync-globals --appsscript <path> --types-dir <dir> [--strict] [--cwd <dir>]
 *   --help | -h
 */

import { exec, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const HELPER_SCHEMA_VERSION = 1;

function emitSuccess(payload) {
  console.log(
    JSON.stringify(
      { schemaVersion: HELPER_SCHEMA_VERSION, ...payload },
      null,
      2,
    ),
  );
}

function emitError(error, details = {}) {
  console.error(
    JSON.stringify(
      { schemaVersion: HELPER_SCHEMA_VERSION, error, ...details },
      null,
      2,
    ),
  );
}

async function exists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

const ATOMIC_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_SYMLINK_DEPTH = 40;

async function resolveAtomicWriteTarget(targetPath) {
  let currentPath = targetPath;
  for (let depth = 0; depth < MAX_SYMLINK_DEPTH; depth += 1) {
    let lstat;
    try {
      lstat = await fs.lstat(currentPath);
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : null;
      if (code === 'ENOENT') {
        return { resolvedPath: currentPath, existingMode: undefined };
      }
      throw err;
    }

    if (!lstat.isSymbolicLink()) {
      return { resolvedPath: currentPath, existingMode: lstat.mode & 0o777 };
    }

    try {
      const resolvedPath = await fs.realpath(currentPath);
      const targetStat = await fs.stat(resolvedPath);
      return { resolvedPath, existingMode: targetStat.mode & 0o777 };
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : null;
      if (code !== 'ENOENT') {
        throw err;
      }
      const linkTarget = await fs.readlink(currentPath);
      const realParent = await fs.realpath(path.dirname(currentPath));
      currentPath = path.resolve(realParent, linkTarget);
    }
  }

  const loopErr = new Error(
    `Too many levels of symbolic links while resolving '${targetPath}'.`,
  );
  loopErr.code = 'ELOOP';
  throw loopErr;
}

async function writeFileAtomic(targetPath, content) {
  const { resolvedPath, existingMode } =
    await resolveAtomicWriteTarget(targetPath);

  const dir = path.dirname(resolvedPath);
  const base = path.basename(resolvedPath);
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${suffix}.tmp`);
  try {
    const writeOptions =
      existingMode !== undefined
        ? { encoding: 'utf-8', mode: existingMode }
        : 'utf-8';
    await fs.writeFile(tmpPath, content, writeOptions);
    if (existingMode !== undefined && process.platform !== 'win32') {
      await fs.chmod(tmpPath, existingMode);
    }
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fs.rename(tmpPath, resolvedPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && typeof err === 'object' ? err.code : null;
        if (!ATOMIC_RENAME_RETRY_CODES.has(code) || attempt === 3) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      await fs.rm(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors so the original write/rename failure is preserved.
    }
    throw err;
  }
}

function stripJsonc(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
    } else {
      out += ch;
    }
  }
  if (inBlockComment) {
    throw new SyntaxError('Unterminated block comment');
  }

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) {
        j += 1;
      }
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

const SCRIPT_ID_RE = /^[A-Za-z0-9_-]+$/;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const VERSION_RE = /^\d+$/;
const RESERVED_WORDS = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isValidScriptId(value) {
  return isNonEmptyString(value) && SCRIPT_ID_RE.test(value);
}

function isValidUserSymbol(value) {
  return (
    isNonEmptyString(value) &&
    IDENTIFIER_RE.test(value) &&
    !RESERVED_WORDS.has(value)
  );
}

function isValidVersion(value) {
  return isNonEmptyString(value) && VERSION_RE.test(value);
}

function isValidManifestVersion(value) {
  if (typeof value === 'string') return isValidVersion(value);
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonDetailed(filePath, options = {}) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      err.code === 'ENOENT'
    ) {
      return { exists: false, data: null, parseError: false };
    }
    return { exists: true, data: null, parseError: true };
  }
  try {
    const data = JSON.parse(options.jsonc ? stripJsonc(raw) : raw);
    return { exists: true, data, parseError: false };
  } catch {
    return { exists: true, data: null, parseError: true };
  }
}

async function readJsonSafe(filePath, options = {}) {
  const result = await readJsonDetailed(filePath, options);
  return result.data;
}

const DEFAULT_VERSIONS_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 2147483647;
const MAX_DIAGNOSTIC_OUTPUT_CHARS = 1000;

const VALUE_FLAGS = new Set([
  'appsscript',
  'symbol',
  'id',
  'version',
  'types-dir',
  'cwd',
  'timeout',
]);

const ALLOWED_FLAGS = {
  inspect: new Set(['cwd', 'help']),
  versions: new Set(['cwd', 'timeout', 'help']),
  'upsert-manifest': new Set([
    'appsscript',
    'symbol',
    'id',
    'version',
    'dev',
    'no-dev',
    'force',
    'cwd',
    'help',
  ]),
  'sync-globals': new Set(['appsscript', 'types-dir', 'strict', 'cwd', 'help']),
};

const USAGE_TEXT = [
  'Usage: dgs-helper.mjs <command> [options]',
  '',
  'Commands:',
  '  inspect [--cwd <dir>]',
  '  versions <scriptId> [--cwd <dir>] [--timeout <ms>]',
  '  upsert-manifest --appsscript <path> --symbol <userSymbol> --id <libraryId> --version <ver> [--dev|--no-dev] [--force] [--cwd <dir>]',
  '  sync-globals --appsscript <path> --types-dir <dir> [--strict] [--cwd <dir>]',
  '',
  'Options:',
  '  --cwd <dir>       Run against the specified project directory instead of process.cwd()',
  '  --timeout <ms>    Timeout in milliseconds for `versions` (default: 60000)',
  '  -h, --help        Show this help message',
].join('\n');

function isFlagToken(arg) {
  if (!isNonEmptyString(arg)) return false;
  if (arg.startsWith('--')) return true;
  return /^-[A-Za-z]/.test(arg);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      const missingValue = VALUE_FLAGS.has(key)
        ? !next || next.startsWith('--') || next === '-h'
        : !next || isFlagToken(next);
      if (missingValue) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else if (/^-[A-Za-z]/.test(arg)) {
      flags[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function validateFlags(command, flags) {
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) return;
  const unknown = Object.keys(flags).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    const formatted = unknown.map((k) => (k.length === 1 ? `-${k}` : `--${k}`));
    emitError(`Unknown flag(s) for '${command}': ${formatted.join(', ')}`);
    process.exit(1);
  }
}

async function resolveEffectiveCwd(flags) {
  if (flags.cwd === undefined) return process.cwd();
  if (!isNonEmptyString(flags.cwd)) {
    emitError('Invalid --cwd: expected a directory path.');
    process.exit(1);
  }
  const resolved = path.resolve(process.cwd(), flags.cwd);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      emitError(`Invalid --cwd '${flags.cwd}': path is not a directory.`);
      process.exit(1);
    }
  } catch {
    emitError(`Invalid --cwd '${flags.cwd}': directory does not exist.`);
    process.exit(1);
  }
  return resolved;
}

const BUILD_OUTPUT_DIR_NAMES = new Set([
  'dist',
  'build',
  'out',
  '.output',
  '.clasp-dist',
  'bundle',
  'release',
  'target',
]);

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.pnpm-store',
  '.yarn',
  '.cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.vite',
  '.turbo',
  '.astro',
  'coverage',
]);

const PREFERRED_SOURCE_DIRS = [
  'server',
  'gas',
  'backend',
  'src/server',
  'src/gas',
  'src/backend',
  'src',
  'public',
  'static',
  'assets',
  '.',
];

const MAX_SCAN_DEPTH = 4;

const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|d\.ts)$/i;

function toPosixPath(value) {
  return value.replaceAll('\\', '/');
}

export function normalizeRelPath(relPath) {
  const rawPosix = toPosixPath(relPath);
  const isUnc = /^\/\/[^/]/.test(rawPosix);
  const normalized = path.posix.normalize(rawPosix).replace(/\/+$/, '');
  const posix = isUnc ? `/${normalized}` : normalized;
  const stripped = posix.replace(/^\.\//, '');
  return stripped === '' ? '.' : stripped;
}

function toRelPosix(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel ? normalizeRelPath(rel) : '.';
}

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isPathInsideDir(relPath, relDir) {
  const normPath = normalizeRelPath(relPath);
  const normDir = normalizeRelPath(relDir);
  if (normDir === '.') return true;
  return normPath === normDir || normPath.startsWith(`${normDir}/`);
}

function hasBuildOutputSegment(relDir) {
  const norm = normalizeRelPath(relDir);
  if (norm === '.') return false;
  return norm
    .split('/')
    .some((segment) => BUILD_OUTPUT_DIR_NAMES.has(segment.toLowerCase()));
}

function globToRegExpSource(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '\\' && i + 1 < glob.length) {
      out += glob[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    } else if (ch === '[') {
      const closeIdx = glob.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        let content = glob.slice(i + 1, closeIdx);
        if (content.startsWith('!')) {
          content = `^${content.slice(1)}`;
        }
        out += `[${content}]`;
        i = closeIdx;
      } else {
        out += '\\[';
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

function parseGitignore(content) {
  const rules = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.replace(/(?<!\\)\s+$/, '');
    if (line === '' || line.startsWith('#')) continue;

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }
    if (line === '') continue;

    const dirOnly = line.endsWith('/');
    if (dirOnly) {
      line = line.replace(/\/+$/, '');
    }
    if (line === '') continue;

    const hasSlash = line.includes('/');
    const anchored = hasSlash;
    if (line.startsWith('/')) {
      line = line.slice(1);
    }
    if (line === '') continue;

    const patternSource = globToRegExpSource(line);
    const regex = new RegExp(
      anchored ? `^${patternSource}$` : `(?:^|/)${patternSource}$`,
    );
    rules.push({ negated, dirOnly, hasSlash, regex });
  }
  return rules;
}

async function readGitignoreRules(projectRoot) {
  const gitignorePath = path.join(projectRoot, '.gitignore');
  try {
    const content = await fs.readFile(gitignorePath, 'utf-8');
    return parseGitignore(content);
  } catch {
    return [];
  }
}

function matchesGitignore(candidate, isDir, rules, options = {}) {
  const { requireSlash = false } = options;
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (requireSlash && !rule.hasSlash) continue;
    if (rule.regex.test(candidate)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function isDirIgnoredByGitignore(relDir, rules) {
  if (rules.length === 0) return false;
  const norm = normalizeRelPath(relDir);
  if (norm === '.') return false;

  const segments = norm.split('/');
  let prefix = '';
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    if (matchesGitignore(prefix, true, rules)) {
      return true;
    }
  }

  // Catch slash-scoped wildcard rules such as `deploy/*` or `deploy/**`
  // without letting bare patterns like `*.json` or `appsscript.json` match.
  return matchesGitignore(`${norm}/__dgs_probe__`, false, rules, {
    requireSlash: true,
  });
}

function isBuildOutputDir(relDir, context) {
  const norm = normalizeRelPath(relDir);
  if (norm === '.') return false;
  if (hasBuildOutputSegment(norm)) return true;
  if (context.tsconfigOutDirs.some((outDir) => isPathInsideDir(norm, outDir))) {
    return true;
  }
  if (isDirIgnoredByGitignore(norm, context.gitignoreRules)) return true;
  return false;
}

function isBuildOutputPath(relFilePath, context) {
  const dir = path.posix.dirname(normalizeRelPath(relFilePath));
  return isBuildOutputDir(dir, context);
}

async function resolveRealPathSafe(targetPath) {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function isManifestBuildOutput(
  projectRoot,
  realProjectRoot,
  absManifestPath,
  relManifestPath,
  buildContext,
) {
  if (
    isInsideDir(projectRoot, absManifestPath) &&
    isBuildOutputPath(relManifestPath, buildContext)
  ) {
    return true;
  }
  const realManifestPath = await resolveRealPathSafe(absManifestPath);
  if (isInsideDir(realProjectRoot, realManifestPath)) {
    const realRelPath = toRelPosix(realProjectRoot, realManifestPath);
    if (isBuildOutputPath(realRelPath, buildContext)) {
      return true;
    }
  }
  return false;
}

async function isRegularFile(targetPath) {
  try {
    return (await fs.stat(targetPath)).isFile();
  } catch {
    return false;
  }
}

async function scanAppsscriptFiles(projectRoot, rootDir) {
  const found = new Set();

  async function walk(absDir, depth) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(absDir, entry.name);
      if (entry.name === 'appsscript.json' && !entry.isDirectory()) {
        const isManifestFile =
          entry.isFile() ||
          (entry.isSymbolicLink() && (await isRegularFile(fullPath)));
        if (isManifestFile) {
          found.add(toRelPosix(projectRoot, fullPath));
        }
      } else if (
        entry.isDirectory() &&
        depth < MAX_SCAN_DEPTH &&
        !SKIP_SCAN_DIRS.has(entry.name)
      ) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(projectRoot, 0);

  if (rootDir !== '.') {
    const absRootManifest = path.resolve(
      projectRoot,
      rootDir,
      'appsscript.json',
    );
    if (
      isInsideDir(projectRoot, absRootManifest) &&
      (await isRegularFile(absRootManifest))
    ) {
      found.add(toRelPosix(projectRoot, absRootManifest));
    }
  }

  return Array.from(found);
}

function isTsconfigFileName(name) {
  return name === 'tsconfig.json' || /^tsconfig\..+\.json$/.test(name);
}

async function resolveTsconfigOutDir(
  absTsconfigPath,
  parsed,
  projectRoot,
  visited = new Set(),
) {
  if (!parsed) return null;
  const rawOutDir = parsed.compilerOptions?.outDir;
  if (isNonEmptyString(rawOutDir)) {
    const resolved = path.resolve(path.dirname(absTsconfigPath), rawOutDir);
    if (!isInsideDir(projectRoot, resolved)) return null;
    const rel = toRelPosix(projectRoot, resolved);
    return rel === '.' ? null : rel;
  }

  const extendsValue = parsed.extends;
  if (
    isNonEmptyString(extendsValue) &&
    (extendsValue.startsWith('./') || extendsValue.startsWith('../'))
  ) {
    const baseCandidate = path.resolve(
      path.dirname(absTsconfigPath),
      extendsValue,
    );
    const candidates = baseCandidate.endsWith('.json')
      ? [baseCandidate]
      : [
          baseCandidate,
          `${baseCandidate}.json`,
          path.join(baseCandidate, 'tsconfig.json'),
        ];
    for (const candidate of candidates) {
      if (visited.has(candidate) || !isInsideDir(projectRoot, candidate))
        continue;
      if (!(await exists(candidate))) continue;
      visited.add(candidate);
      const baseParsed = await readJsonSafe(candidate, { jsonc: true });
      const inherited = await resolveTsconfigOutDir(
        candidate,
        baseParsed,
        projectRoot,
        visited,
      );
      if (inherited) return inherited;
    }
  }

  return null;
}

function extractTsconfigScopeDirs(entryList, tsconfigRelDir) {
  if (!Array.isArray(entryList)) return [];
  const dirs = [];
  for (const rawEntry of entryList) {
    if (!isNonEmptyString(rawEntry)) continue;
    const posixEntry = toPosixPath(rawEntry);
    const globMatch = posixEntry.search(/[*?[]/);
    let basePart;
    if (globMatch >= 0) {
      const beforeGlob = posixEntry.slice(0, globMatch);
      const lastSlash = beforeGlob.lastIndexOf('/');
      basePart = lastSlash >= 0 ? beforeGlob.slice(0, lastSlash) : '.';
    } else if (SCRIPT_FILE_EXT_RE.test(posixEntry)) {
      basePart = path.posix.dirname(posixEntry);
    } else {
      basePart = posixEntry;
    }
    const joined =
      tsconfigRelDir === '.'
        ? basePart
        : path.posix.join(tsconfigRelDir, basePart);
    const normalized = normalizeRelPath(joined);
    if (normalized === '..' || normalized.startsWith('../')) continue;
    dirs.push(normalized);
  }
  return dirs;
}

function isGasTsconfig(relPath, summary) {
  const baseName = path.posix.basename(relPath).toLowerCase();
  const relDir = path.posix.dirname(relPath).toLowerCase();
  const types = Array.isArray(summary.types) ? summary.types : [];
  if (types.includes('google-apps-script')) return true;
  if (/^tsconfig\.(?:gas|server|backend)(?:\..+)?\.json$/.test(baseName)) {
    return true;
  }
  if (
    baseName === 'tsconfig.json' &&
    /(?:^|\/)(?:server|gas|backend)(?:\/|$)/.test(relDir)
  ) {
    return true;
  }
  return false;
}

async function discoverTsconfigs(projectRoot, appsscriptFiles, gitignoreRules) {
  const queue = [];
  const seen = new Set();
  const tsconfigs = {};
  const tsconfigMeta = [];

  async function enqueueDir(absDir) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && isTsconfigFileName(entry.name)) {
        const absPath = path.join(absDir, entry.name);
        if (!isInsideDir(projectRoot, absPath)) continue;
        const rel = toRelPosix(projectRoot, absPath);
        if (!seen.has(rel)) {
          seen.add(rel);
          queue.push(absPath);
        }
      }
    }
  }

  await enqueueDir(projectRoot);

  const candidateDirs = new Set();
  for (const relFile of appsscriptFiles) {
    const relDir = path.posix.dirname(relFile);
    if (relDir === '.') continue;
    if (hasBuildOutputSegment(relDir)) continue;
    if (isDirIgnoredByGitignore(relDir, gitignoreRules)) continue;
    candidateDirs.add(relDir);
  }
  for (const relDir of candidateDirs) {
    await enqueueDir(path.join(projectRoot, relDir));
  }

  while (queue.length > 0) {
    const absPath = queue.shift();
    const relPath = toRelPosix(projectRoot, absPath);
    const relDir = path.posix.dirname(relPath);
    const parsed = await readJsonSafe(absPath, { jsonc: true });

    if (!parsed) {
      tsconfigs[relPath] = { parseError: true };
      continue;
    }

    const summary = {
      include: parsed.include ?? null,
      exclude: parsed.exclude ?? null,
      types: parsed.compilerOptions?.types ?? null,
      typeRoots: parsed.compilerOptions?.typeRoots ?? null,
    };
    tsconfigs[relPath] = summary;

    const outDir = await resolveTsconfigOutDir(absPath, parsed, projectRoot);
    const includeDirs = Array.isArray(parsed.include)
      ? extractTsconfigScopeDirs(parsed.include, relDir)
      : relDir === '.'
        ? []
        : [relDir];
    const excludeDirs = Array.isArray(parsed.exclude)
      ? extractTsconfigScopeDirs(
          parsed.exclude.filter((entry) => {
            if (!isNonEmptyString(entry)) return false;
            const posix = toPosixPath(entry).replace(/\/+$/, '');
            if (SCRIPT_FILE_EXT_RE.test(posix)) return false;
            if (/[*?[]/.test(posix)) {
              return /\/\*\*(?:\/\*)?$|\/\*$/.test(posix);
            }
            return true;
          }),
          relDir,
        )
      : [];

    tsconfigMeta.push({
      relPath,
      outDir,
      isGas: isGasTsconfig(relPath, summary),
      lib: Array.isArray(parsed.compilerOptions?.lib)
        ? parsed.compilerOptions.lib.filter(isNonEmptyString)
        : [],
      includeDirs: includeDirs.filter((dir) => dir !== '.'),
      excludeDirs: excludeDirs.filter((dir) => dir !== '.'),
    });

    if (Array.isArray(parsed.references)) {
      for (const ref of parsed.references) {
        if (!isNonEmptyString(ref?.path)) continue;
        const refTarget = path.resolve(path.dirname(absPath), ref.path);
        if (!isInsideDir(projectRoot, refTarget)) continue;
        const refAbs = refTarget.endsWith('.json')
          ? refTarget
          : path.join(refTarget, 'tsconfig.json');
        const refRel = toRelPosix(projectRoot, refAbs);
        if (hasBuildOutputSegment(path.posix.dirname(refRel))) continue;
        if (
          !seen.has(refRel) &&
          isInsideDir(projectRoot, refAbs) &&
          (await exists(refAbs))
        ) {
          seen.add(refRel);
          queue.push(refAbs);
        }
      }
    }
  }

  const tsconfigOutDirs = Array.from(
    new Set(tsconfigMeta.map((m) => m.outDir).filter(Boolean)),
  );

  return { tsconfigs, tsconfigMeta, tsconfigOutDirs };
}

function matchesGasTsconfigScope(relFilePath, tsconfigMeta) {
  const manifestDir = path.posix.dirname(normalizeRelPath(relFilePath));
  return tsconfigMeta.some((meta) => {
    if (!meta.isGas) return false;
    if (meta.includeDirs.length === 0) return false;
    const included = meta.includeDirs.some((dir) =>
      isPathInsideDir(manifestDir, dir),
    );
    if (!included) return false;
    const excluded = meta.excludeDirs.some((dir) =>
      isPathInsideDir(manifestDir, dir),
    );
    return !excluded;
  });
}

function rankSourceCandidates(candidates, options) {
  const { claspFound, rootDir, rootDirIsBuildOutput, tsconfigMeta } = options;

  function score(relFilePath) {
    const manifestDir = path.posix.dirname(normalizeRelPath(relFilePath));
    const matchesNonBuildRootDir =
      claspFound &&
      !rootDirIsBuildOutput &&
      relFilePath === normalizeRelPath(`${rootDir}/appsscript.json`);
    const matchesGasTs = matchesGasTsconfigScope(relFilePath, tsconfigMeta);
    const preferredIdx = PREFERRED_SOURCE_DIRS.indexOf(manifestDir);
    const preferredRank =
      preferredIdx >= 0 ? preferredIdx : PREFERRED_SOURCE_DIRS.length;
    const depth = manifestDir === '.' ? 0 : manifestDir.split('/').length;

    return {
      tier: matchesNonBuildRootDir ? 0 : matchesGasTs ? 1 : 2,
      preferredRank,
      depth,
      relFilePath,
    };
  }

  return [...candidates].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa.tier !== sb.tier) return sa.tier - sb.tier;
    if (sa.preferredRank !== sb.preferredRank) {
      return sa.preferredRank - sb.preferredRank;
    }
    if (sa.depth !== sb.depth) return sa.depth - sb.depth;
    if (sa.relFilePath < sb.relFilePath) return -1;
    if (sa.relFilePath > sb.relFilePath) return 1;
    return 0;
  });
}

function matchesDeclarationPath(relPath, rules) {
  const norm = normalizeRelPath(relPath);
  const segments = norm.split('/');
  const dirCandidates = segments
    .slice(0, -1)
    .map((_, i) => segments.slice(0, i + 1).join('/'));
  let dirIgnored = false;
  let fileIgnored = false;
  for (const rule of rules) {
    if (rule.dirOnly) {
      if (dirCandidates.some((dir) => rule.regex.test(dir))) {
        dirIgnored = !rule.negated;
      }
    } else if (rule.regex.test(norm)) {
      fileIgnored = !rule.negated;
    }
  }
  return dirIgnored || fileIgnored;
}

function doesClaspIgnoreDts(content) {
  const rules = parseGitignore(content);
  if (rules.length === 0) return false;
  return matchesDeclarationPath('types/dgs/__dgs_probe__.d.ts', rules);
}

async function analyzeProject(projectRoot) {
  const claspPath = path.join(projectRoot, '.clasp.json');
  const claspResult = await readJsonDetailed(claspPath);
  const claspConfig = isPlainObject(claspResult.data) ? claspResult.data : null;
  const claspFound = claspResult.exists;
  const claspParseError =
    claspResult.parseError ||
    (claspResult.exists && !isPlainObject(claspResult.data));
  const rootDir = isNonEmptyString(claspConfig?.rootDir)
    ? normalizeRelPath(claspConfig.rootDir)
    : '.';

  const gitignoreRules = await readGitignoreRules(projectRoot);
  const appsscriptFiles = await scanAppsscriptFiles(projectRoot, rootDir);
  const { tsconfigs, tsconfigMeta, tsconfigOutDirs } = await discoverTsconfigs(
    projectRoot,
    appsscriptFiles,
    gitignoreRules,
  );

  const buildContext = {
    gitignoreRules,
    tsconfigOutDirs,
  };
  const rootDirIsBuildOutput = isBuildOutputDir(rootDir, buildContext);

  const realProjectRoot = await resolveRealPathSafe(projectRoot);
  const rawSourceCandidates = [];
  const artifactPaths = [];
  for (const relFilePath of appsscriptFiles) {
    const absFilePath = path.join(projectRoot, relFilePath);
    if (
      await isManifestBuildOutput(
        projectRoot,
        realProjectRoot,
        absFilePath,
        relFilePath,
        buildContext,
      )
    ) {
      artifactPaths.push(relFilePath);
    } else {
      rawSourceCandidates.push(relFilePath);
    }
  }
  artifactPaths.sort();

  const sourceCandidates = rankSourceCandidates(rawSourceCandidates, {
    claspFound: Boolean(claspConfig),
    rootDir,
    rootDirIsBuildOutput,
    tsconfigMeta,
  });

  const appsscriptPath = sourceCandidates[0] ?? null;
  const warnings = [];
  if (claspParseError) {
    warnings.push(
      "Failed to parse '.clasp.json' as valid JSON. Fix syntax errors before running clasp commands.",
    );
  }
  if (sourceCandidates.length === 0 && artifactPaths.length > 0) {
    warnings.push(
      `Only build output manifest(s) found (${artifactPaths.join(', ')}). Do not edit build artifacts directly; locate or create the canonical appsscript.json in a source directory (e.g. server/, src/, or public/).`,
    );
  } else if (sourceCandidates.length > 1) {
    warnings.push(
      `Multiple source appsscript.json candidates found (${sourceCandidates.join(', ')}). Selected '${appsscriptPath}'. Confirm this is the intended canonical manifest.`,
    );
  }
  if (
    claspConfig &&
    rootDir !== '.' &&
    !rootDirIsBuildOutput &&
    appsscriptPath !== null &&
    !isPathInsideDir(appsscriptPath, rootDir)
  ) {
    warnings.push(
      `Selected manifest '${appsscriptPath}' is outside non-build clasp rootDir '${rootDir}'. Confirm your clasp layout before editing.`,
    );
  }
  for (const meta of tsconfigMeta) {
    if (!meta.isGas) continue;
    const hasDomLib = meta.lib.some((entry) => entry.toLowerCase() === 'dom');
    const isServerDir = (dir) =>
      /(?:^|\/)(?:server|gas|backend)(?:\/|$)/i.test(dir);
    const hasServerDir = meta.includeDirs.some(isServerDir);
    const hasFrontendDir = meta.includeDirs.some(
      (dir) =>
        /^(?:src|client|frontend)(?:\/|$)/i.test(dir) && !isServerDir(dir),
    );
    if (hasDomLib || (hasFrontendDir && hasServerDir)) {
      warnings.push(
        `'${meta.relPath}' appears to mix GAS types with browser/frontend scope. Avoid referencing GAS library globals from frontend code, or split GAS code into a dedicated tsconfig.gas.json.`,
      );
    }
  }

  return {
    claspFound,
    claspConfig,
    claspParseError,
    rootDir,
    rootDirIsBuildOutput,
    buildContext,
    appsscriptPath,
    sourceCandidates,
    artifactPaths,
    tsconfigs,
    warnings,
  };
}

async function resolveProjectRootForManifest(absAppsscript, cwd) {
  const startDir = path.dirname(absAppsscript);
  let current = startDir;
  let fallbackMarkerDir = null;

  for (let i = 0; i < 6; i += 1) {
    if (await exists(path.join(current, '.clasp.json'))) {
      return current;
    }
    if (
      !fallbackMarkerDir &&
      ((await exists(path.join(current, 'package.json'))) ||
        (await exists(path.join(current, '.git'))))
    ) {
      fallbackMarkerDir = current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (fallbackMarkerDir) return fallbackMarkerDir;
  if (isInsideDir(cwd, absAppsscript)) return cwd;

  let fallback = startDir;
  while (BUILD_OUTPUT_DIR_NAMES.has(path.basename(fallback).toLowerCase())) {
    const parent = path.dirname(fallback);
    if (parent === fallback) break;
    fallback = parent;
  }
  return fallback;
}

async function cmdInspect(cwd) {
  const analysis = await analyzeProject(cwd);
  const appsscriptResult = analysis.appsscriptPath
    ? await readJsonDetailed(path.join(cwd, analysis.appsscriptPath))
    : null;
  const appsscriptParseError = Boolean(
    appsscriptResult &&
      (appsscriptResult.parseError ||
        (appsscriptResult.exists && !isPlainObject(appsscriptResult.data))),
  );
  const appsscriptConfig =
    appsscriptResult && isPlainObject(appsscriptResult.data)
      ? appsscriptResult.data
      : null;

  const warnings = [...analysis.warnings];
  if (appsscriptParseError && analysis.appsscriptPath) {
    warnings.push(
      `Failed to parse '${analysis.appsscriptPath}' as valid JSON. Fix syntax errors before updating libraries.`,
    );
  }

  const pkg = await readJsonSafe(path.join(cwd, 'package.json'));
  const allDeps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };
  const bundlers = ['vite', 'rolldown', 'rollup', 'esbuild', 'webpack'].filter(
    (b) => b in allDeps,
  );

  const claspIgnorePath = path.join(cwd, '.claspignore');
  const hasClaspIgnore = await exists(claspIgnorePath);
  let ignoresDts = false;
  if (hasClaspIgnore) {
    const content = await fs.readFile(claspIgnorePath, 'utf-8');
    ignoresDts = doesClaspIgnoreDts(content);
  }

  const result = {
    cwd,
    clasp: {
      found: analysis.claspFound,
      rootDir: analysis.rootDir,
      rootDirIsBuildOutput: analysis.rootDirIsBuildOutput,
      ...(analysis.claspParseError ? { parseError: true } : {}),
    },
    appsscript: {
      path: analysis.appsscriptPath,
      sourceCandidates: analysis.sourceCandidates,
      artifactPaths: analysis.artifactPaths,
      libraries: Array.isArray(appsscriptConfig?.dependencies?.libraries)
        ? appsscriptConfig.dependencies.libraries
        : [],
      ...(appsscriptParseError ? { parseError: true } : {}),
    },
    tsconfigs: analysis.tsconfigs,
    hasGasTypes: '@types/google-apps-script' in allDeps,
    bundlers,
    claspIgnore: {
      found: hasClaspIgnore,
      ignoresDts,
    },
    warnings,
  };

  emitSuccess(result);
}

async function resolveLocalClaspBin(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const pkgDir = path.join(current, 'node_modules', '@google', 'clasp');
    const pkgPath = path.join(pkgDir, 'package.json');
    const pkg = await readJsonSafe(pkgPath);
    if (isPlainObject(pkg)) {
      let binRel = null;
      if (typeof pkg.bin === 'string') {
        binRel = pkg.bin;
      } else if (isPlainObject(pkg.bin)) {
        binRel =
          typeof pkg.bin.clasp === 'string'
            ? pkg.bin.clasp
            : (Object.values(pkg.bin).find((v) => typeof v === 'string') ??
              null);
      }
      if (isNonEmptyString(binRel)) {
        const resolved = path.resolve(pkgDir, binRel);
        if (isInsideDir(pkgDir, resolved) && (await exists(resolved))) {
          return resolved;
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function isCommandNotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  if ('code' in err) {
    if (err.code === 'ENOENT' || err.code === 127 || err.code === 9009) {
      return true;
    }
  }
  const message =
    'stderr' in err && typeof err.stderr === 'string'
      ? err.stderr
      : err instanceof Error
        ? err.message
        : String(err);
  return /is not recognized as an internal or external command|command not found/i.test(
    message,
  );
}

function truncateDiagnostic(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= MAX_DIAGNOSTIC_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_DIAGNOSTIC_OUTPUT_CHARS)}...`;
}

async function runClaspVersions(tmpClaspPath, cwd, timeoutMs) {
  const execOpts = { cwd, timeout: timeoutMs };
  const localClaspBin = await resolveLocalClaspBin(cwd);
  if (localClaspBin) {
    return execFileAsync(
      process.execPath,
      [localClaspBin, 'versions', '--project', tmpClaspPath],
      execOpts,
    );
  }

  if (process.platform === 'win32') {
    const winExecOpts = {
      ...execOpts,
      env: { ...process.env, DGS_PROJECT: tmpClaspPath },
    };
    try {
      return await execAsync(
        'clasp versions --project "%DGS_PROJECT%"',
        winExecOpts,
      );
    } catch (err) {
      if (!isCommandNotFoundError(err)) throw err;
      return execAsync(
        'npx --no-install clasp versions --project "%DGS_PROJECT%"',
        winExecOpts,
      );
    }
  }

  try {
    return await execFileAsync(
      'clasp',
      ['versions', '--project', tmpClaspPath],
      execOpts,
    );
  } catch (err) {
    if (!isCommandNotFoundError(err)) throw err;
    return execFileAsync(
      'npx',
      ['--no-install', 'clasp', 'versions', '--project', tmpClaspPath],
      execOpts,
    );
  }
}

async function cmdVersions(scriptId, flags, cwd) {
  if (!isNonEmptyString(scriptId)) {
    emitError('Missing required <scriptId>');
    process.exit(1);
  }
  if (!isValidScriptId(scriptId)) {
    emitError(
      `Invalid <scriptId> '${scriptId}'. Must match /^[A-Za-z0-9_-]+$/.`,
    );
    process.exit(1);
  }

  let timeoutMs = DEFAULT_VERSIONS_TIMEOUT_MS;
  if (flags.timeout !== undefined) {
    const parsedTimeout = isValidVersion(flags.timeout)
      ? Number(flags.timeout)
      : Number.NaN;
    if (
      !Number.isSafeInteger(parsedTimeout) ||
      parsedTimeout < 1 ||
      parsedTimeout > MAX_TIMEOUT_MS
    ) {
      emitError(
        `Invalid --timeout '${String(flags.timeout)}'. Must be an integer between 1 and ${MAX_TIMEOUT_MS} milliseconds.`,
      );
      process.exit(1);
    }
    timeoutMs = parsedTimeout;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgs-versions-'));
  const tmpClaspPath = path.join(tmpDir, '.clasp.json');
  try {
    await fs.writeFile(
      tmpClaspPath,
      JSON.stringify({ scriptId }, null, 2),
      'utf-8',
    );
    const { stdout } = await runClaspVersions(tmpClaspPath, cwd, timeoutMs);
    const versions = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .map((line) => line.match(/^(\d+)\s+-\s*(.*)$/))
      .filter((match) => match !== null)
      .map((match) => ({
        version: match[1],
        description: match[2].trim(),
      }))
      .sort((a, b) => Number(a.version) - Number(b.version));

    const latest = versions.at(-1) ?? null;
    const hasDeployedVersions = versions.length > 0;
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    emitSuccess({
      scriptId,
      hasDeployedVersions,
      latest,
      versions,
      ...(!hasDeployedVersions && firstLine ? { message: firstLine } : {}),
    });
  } catch (err) {
    const errObj = err && typeof err === 'object' ? err : {};
    const stderr = truncateDiagnostic(errObj.stderr);
    const stdout = truncateDiagnostic(errObj.stdout);
    emitError(
      truncateDiagnostic(err instanceof Error ? err.message : String(err)),
      {
        scriptId,
        exitCode: typeof errObj.code === 'number' ? errObj.code : null,
        killed: Boolean(errObj.killed),
        signal: typeof errObj.signal === 'string' ? errObj.signal : null,
        ...(stderr ? { stderr } : {}),
        ...(stdout ? { stdout } : {}),
        hint: 'Ensure @google/clasp is installed and logged in, check network/timeout (--timeout <ms>), or ask the user for the version number.',
      },
    );
    process.exitCode = 1;
  } finally {
    try {
      await fs.rm(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 200,
      });
    } catch {
      // Ignore transient cleanup errors (e.g. Windows EBUSY) so the command outcome is not masked.
    }
  }
}

function findDuplicateUserSymbol(libs) {
  const seen = new Map();
  for (const item of libs) {
    if (!isPlainObject(item) || !isNonEmptyString(item.userSymbol)) continue;
    const prevIds = seen.get(item.userSymbol);
    if (prevIds) {
      prevIds.push(item.libraryId ?? null);
      return { userSymbol: item.userSymbol, libraryIds: prevIds };
    }
    seen.set(item.userSymbol, [item.libraryId ?? null]);
  }
  return null;
}

async function cmdUpsertManifest(flags, cwd) {
  const { appsscript, symbol, id, version, dev, force } = flags;
  const noDev = flags['no-dev'];
  if (
    !isNonEmptyString(appsscript) ||
    !isNonEmptyString(symbol) ||
    !isNonEmptyString(id) ||
    !isNonEmptyString(version)
  ) {
    emitError(
      'Required flags: --appsscript <path> --symbol <userSymbol> --id <libraryId> --version <ver>',
    );
    process.exit(1);
  }
  if (!isValidUserSymbol(symbol)) {
    emitError(
      `Invalid --symbol '${symbol}'. Must be a valid non-reserved JavaScript identifier.`,
    );
    process.exit(1);
  }
  if (!isValidScriptId(id)) {
    emitError(`Invalid --id '${id}'. Must match /^[A-Za-z0-9_-]+$/.`);
    process.exit(1);
  }
  if (!isValidVersion(version)) {
    emitError(
      `Invalid --version '${version}'. Must be a non-negative integer string.`,
    );
    process.exit(1);
  }

  const enableDev = dev === true;
  const disableDev = noDev === true;
  if (enableDev && disableDev) {
    emitError('Cannot specify both --dev and --no-dev.');
    process.exit(1);
  }

  const absAppsscript = path.resolve(cwd, appsscript);
  const projectRoot = await resolveProjectRootForManifest(absAppsscript, cwd);
  const realProjectRoot = await resolveRealPathSafe(projectRoot);
  const relAppsscript = toRelPosix(projectRoot, absAppsscript);
  const analysis = await analyzeProject(projectRoot);
  const isForced = force === true;

  if (
    !isForced &&
    (await isManifestBuildOutput(
      projectRoot,
      realProjectRoot,
      absAppsscript,
      relAppsscript,
      analysis.buildContext,
    ))
  ) {
    const canonicalPath = analysis.appsscriptPath;
    const message = canonicalPath
      ? `Refusing to modify build output manifest '${relAppsscript}'. Use canonical manifest '${canonicalPath}' instead, or pass --force to override.`
      : `Refusing to modify build output manifest '${relAppsscript}'. No canonical source manifest was found; place appsscript.json in a source directory (e.g. server/, src/, or public/), or pass --force to override.`;
    emitError(message, {
      appsscript: relAppsscript,
      canonicalPath,
      sourceCandidates: analysis.sourceCandidates,
      hint: 'Pass --force only if you intentionally want to write to a build output directory.',
    });
    process.exit(1);
  }

  const manifestResult = await readJsonDetailed(absAppsscript);
  if (!manifestResult.exists) {
    emitError(`Cannot read manifest '${appsscript}'.`);
    process.exit(1);
  }
  if (manifestResult.parseError || !isPlainObject(manifestResult.data)) {
    emitError(`Failed to parse '${appsscript}' as a JSON object.`);
    process.exit(1);
  }

  const config = manifestResult.data;
  if (!isPlainObject(config.dependencies)) config.dependencies = {};
  if (!Array.isArray(config.dependencies.libraries)) {
    config.dependencies.libraries = [];
  }

  const libs = config.dependencies.libraries;
  const idx = libs.findIndex((item) => item?.libraryId === id);

  let action;
  let entry;
  const nextLibs = [...libs];
  if (idx >= 0) {
    const prev = isPlainObject(libs[idx]) ? { ...libs[idx] } : {};
    entry = {
      ...prev,
      userSymbol: symbol,
      version,
      libraryId: id,
    };
    action = 'updated';
  } else {
    entry = {
      userSymbol: symbol,
      version,
      libraryId: id,
    };
    action = 'added';
  }

  if (enableDev) {
    entry.developmentMode = true;
  } else if (disableDev) {
    delete entry.developmentMode;
  }

  if (idx >= 0) {
    nextLibs[idx] = entry;
  } else {
    nextLibs.push(entry);
  }

  const duplicate = findDuplicateUserSymbol(nextLibs);
  if (duplicate) {
    emitError(
      `Duplicate userSymbol '${duplicate.userSymbol}' detected across libraries (${duplicate.libraryIds.join(', ')}).`,
      { duplicate },
    );
    process.exit(1);
  }

  config.dependencies.libraries = nextLibs;
  await writeFileAtomic(absAppsscript, `${JSON.stringify(config, null, 2)}\n`);
  emitSuccess({
    action,
    appsscript: toRelPosix(cwd, absAppsscript),
    entry,
    ...(isForced ? { forced: true } : {}),
  });
}

async function scanTypeDefinitions(typesDir) {
  if (!(await exists(typesDir))) return [];
  const entries = await fs.readdir(typesDir);
  const dtsFiles = entries.filter(
    (name) => name.endsWith('.d.ts') && name !== 'globals.d.ts',
  );

  const definitions = [];
  for (const file of dtsFiles) {
    const content = await fs.readFile(path.join(typesDir, file), 'utf-8');
    const scriptIdMatch = content.match(/@scriptId\s+`?([A-Za-z0-9_-]+)`?/);
    const nsMatch = content.match(
      /namespace\s+Libraries\s*\{[\s\S]*?namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\{/,
    );
    if (nsMatch) {
      definitions.push({
        file,
        scriptId: scriptIdMatch ? scriptIdMatch[1] : null,
        canonicalNamespace: nsMatch[1],
      });
    }
  }
  return definitions;
}

async function cmdSyncGlobals(flags, cwd) {
  const { appsscript, strict } = flags;
  const typesDir = flags['types-dir'];
  if (!isNonEmptyString(appsscript) || !isNonEmptyString(typesDir)) {
    emitError('Required flags: --appsscript <path> --types-dir <dir>');
    process.exit(1);
  }

  const absAppsscript = path.resolve(cwd, appsscript);
  const absTypesDir = path.resolve(cwd, typesDir);
  const manifestResult = await readJsonDetailed(absAppsscript);
  if (!manifestResult.exists || manifestResult.parseError) {
    emitError(`Cannot read ${appsscript}`);
    process.exit(1);
  }
  const config = manifestResult.data;
  if (!isPlainObject(config)) {
    emitError(`Manifest '${appsscript}' must be a JSON object.`);
    process.exit(1);
  }

  const rawLibs = config.dependencies?.libraries;
  if (rawLibs != null && !Array.isArray(rawLibs)) {
    emitError(
      `Invalid dependencies.libraries in '${appsscript}': expected an array.`,
    );
    process.exit(1);
  }
  const libs = rawLibs ?? [];

  for (let i = 0; i < libs.length; i += 1) {
    const lib = libs[i];
    if (!isPlainObject(lib)) {
      emitError(`Invalid library entry at index ${i} in '${appsscript}'.`);
      process.exit(1);
    }
    if (!isValidUserSymbol(lib.userSymbol)) {
      emitError(
        `Invalid userSymbol '${String(lib.userSymbol)}' at index ${i}. Must be a valid non-reserved JavaScript identifier.`,
      );
      process.exit(1);
    }
    if (!isValidScriptId(lib.libraryId)) {
      emitError(
        `Invalid libraryId '${String(lib.libraryId)}' for '${lib.userSymbol}'. Must match /^[A-Za-z0-9_-]+$/.`,
      );
      process.exit(1);
    }
    if (lib.version !== undefined && !isValidManifestVersion(lib.version)) {
      emitError(
        `Invalid version '${String(lib.version)}' for '${lib.userSymbol}'. Must be a non-negative integer string.`,
      );
      process.exit(1);
    }
  }

  const duplicate = findDuplicateUserSymbol(libs);
  if (duplicate) {
    emitError(
      `Duplicate userSymbol '${duplicate.userSymbol}' detected across libraries (${duplicate.libraryIds.join(', ')}).`,
      { duplicate },
    );
    process.exit(1);
  }

  const definitions = await scanTypeDefinitions(absTypesDir);

  const bindings = [];
  const unmatched = [];

  for (const lib of libs) {
    const match =
      definitions.find((d) => d.scriptId && d.scriptId === lib.libraryId) ??
      definitions.find(
        (d) =>
          !d.scriptId &&
          d.canonicalNamespace.toLowerCase() ===
            String(lib.userSymbol).toLowerCase(),
      );

    if (match) {
      bindings.push({
        userSymbol: lib.userSymbol,
        canonicalNamespace: match.canonicalNamespace,
        sourceFile: match.file,
      });
    } else {
      unmatched.push({
        userSymbol: lib.userSymbol,
        libraryId: lib.libraryId,
      });
    }
  }

  if (strict === true && unmatched.length > 0) {
    emitError(
      `Unmatched GAS libraries found in --strict mode: ${unmatched.map((u) => u.userSymbol).join(', ')}`,
      { bindings, unmatched },
    );
    process.exit(1);
  }

  const lines = [
    '// Auto-generated by dgs from appsscript.json — do not edit manually.',
    '// Each GAS library is exposed as a global namespace matching its `userSymbol`.',
    '',
    ...bindings.map(
      (b) =>
        `declare const ${b.userSymbol}: typeof GoogleAppsScript.Libraries.${b.canonicalNamespace};`,
    ),
    '',
  ];

  await fs.mkdir(absTypesDir, { recursive: true });
  const absOutPath = path.join(absTypesDir, 'globals.d.ts');
  await writeFileAtomic(absOutPath, lines.join('\n'));

  const outPath = toRelPosix(cwd, absOutPath);
  emitSuccess({ outPath, bindings, unmatched });
}

async function main() {
  const [, , command, ...rest] = process.argv;
  if (!command) {
    console.error(USAGE_TEXT);
    process.exit(1);
  }
  if (command === '-h' || command === '--help') {
    console.log(USAGE_TEXT);
    return;
  }

  const { flags, positional } = parseFlags(rest);
  if (flags.help === true) {
    console.log(USAGE_TEXT);
    return;
  }

  if (!Object.hasOwn(ALLOWED_FLAGS, command)) {
    emitError(
      `Unknown command '${command}'. Run with --help to see available commands.`,
    );
    process.exit(1);
  }

  validateFlags(command, flags);
  const effectiveCwd = await resolveEffectiveCwd(flags);

  switch (command) {
    case 'inspect':
      await cmdInspect(effectiveCwd);
      break;
    case 'versions':
      await cmdVersions(positional[0], flags, effectiveCwd);
      break;
    case 'upsert-manifest':
      await cmdUpsertManifest(flags, effectiveCwd);
      break;
    case 'sync-globals':
      await cmdSyncGlobals(flags, effectiveCwd);
      break;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    emitError(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
