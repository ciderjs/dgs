import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { SyntaxKind } from 'typescript/ast';
import {
  API,
  formatDiagnostics,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
} from 'typescript/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = process.cwd();
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'dgs');
const TYPES_SRC_DIR = path.join(SKILL_DIR, 'assets', 'types');
const REGISTRY_PATH = path.join(
  SKILL_DIR,
  'references',
  'known-libraries.json',
);
const HELPER_PATH = path.join(SKILL_DIR, 'scripts', 'dgs-helper.mjs');

interface KnownLibrary {
  id: string;
  canonicalNamespace: string;
  userSymbol: string;
  libraryId: string;
  bundledTypes: string | null;
  sourceRepo: string | null;
  upstreamVersion: string | null;
  verifiedAt: string | null;
  category: string;
  preferNpmWhenBundled: boolean;
}

interface KnownLibrariesRegistry {
  schemaVersion: number;
  libraries: KnownLibrary[];
}

describe('bundled GAS library type definitions', () => {
  let api: API;
  let registry: KnownLibrariesRegistry;
  let bundledLibraries: KnownLibrary[];

  beforeAll(async () => {
    api = new API({ cwd: REPO_ROOT });
    const raw = await fs.readFile(REGISTRY_PATH, 'utf-8');
    registry = JSON.parse(raw) as KnownLibrariesRegistry;
    bundledLibraries = registry.libraries.filter(
      (lib) => lib.bundledTypes !== null,
    );
  });

  afterAll(() => {
    api?.close();
  });

  it('keeps package.json version synchronized with skills/dgs/SKILL.md metadata.version', async () => {
    const pkgRaw = await fs.readFile(
      path.join(REPO_ROOT, 'package.json'),
      'utf-8',
    );
    const pkg = JSON.parse(pkgRaw) as { version?: string };
    const skillMd = await fs.readFile(
      path.join(SKILL_DIR, 'SKILL.md'),
      'utf-8',
    );
    const frontmatterMatch = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(
      frontmatterMatch,
      'SKILL.md must have YAML frontmatter',
    ).not.toBeNull();
    const versionMatch = frontmatterMatch?.[1].match(
      /^metadata:\r?\n(?:[ \t]+[^\r\n]+\r?\n)*?[ \t]+version:\s*["']?([^\s"']+)["']?/m,
    );
    expect(
      versionMatch,
      'SKILL.md metadata.version must be defined',
    ).not.toBeNull();
    expect(versionMatch?.[1]).toBe(pkg.version);
  });

  it('has valid known-libraries.json entries with no duplicate IDs', () => {
    expect(registry.schemaVersion).toBe(1);
    expect(registry.libraries.length).toBeGreaterThan(0);
    expect(bundledLibraries.length).toBeGreaterThanOrEqual(10);

    const ids = new Set<string>();
    const libraryIds = new Set<string>();
    for (const lib of registry.libraries) {
      expect(ids.has(lib.id)).toBe(false);
      expect(libraryIds.has(lib.libraryId)).toBe(false);
      ids.add(lib.id);
      libraryIds.add(lib.libraryId);

      if (lib.bundledTypes !== null) {
        expect(
          typeof lib.upstreamVersion === 'string' &&
            lib.upstreamVersion.length > 0,
          `${lib.id}: bundled library must specify upstreamVersion`,
        ).toBe(true);
        expect(
          lib.verifiedAt,
          `${lib.id}: bundled library must specify verifiedAt (YYYY-MM-DD)`,
        ).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      } else {
        expect(lib.upstreamVersion).toBeNull();
        expect(lib.verifiedAt).toBeNull();
      }
    }
  });

  it('keeps every bundled .d.ts strictly ambient with matching metadata', async () => {
    for (const lib of bundledLibraries) {
      const filePath = path.join(SKILL_DIR, lib.bundledTypes as string);
      const content = await fs.readFile(filePath, 'utf-8');

      expect(content, `${lib.id}: missing @scriptId`).toContain(
        `@scriptId ${lib.libraryId}`,
      );
      expect(content, `${lib.id}: missing canonical namespace`).toMatch(
        new RegExp(`namespace\\s+${lib.canonicalNamespace}\\s*\\{`),
      );

      const retained = api.createSourceFile(filePath, content);
      try {
        for (const stmt of retained.sourceFile.statements) {
          const isModuleSyntax =
            stmt.kind === SyntaxKind.ImportDeclaration ||
            stmt.kind === SyntaxKind.ExportDeclaration ||
            stmt.kind === SyntaxKind.ExportAssignment;
          expect(
            isModuleSyntax,
            `${lib.id}: top-level import/export turns .d.ts into a module and breaks global namespaces`,
          ).toBe(false);

          expect(
            stmt.kind === SyntaxKind.VariableStatement,
            `${lib.id}: global declare const belongs in globals.d.ts, not in Layer 1 library .d.ts`,
          ).toBe(false);
        }
      } finally {
        retained.dispose();
      }
    }
  });

  describe('TypeScript compilation with generated globals.d.ts', () => {
    let tmpDir: string;

    beforeAll(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgs-types-test-'));
      const typesDir = path.join(tmpDir, 'types', 'dgs');
      await fs.mkdir(typesDir, { recursive: true });

      const files = await fs.readdir(TYPES_SRC_DIR);
      for (const file of files) {
        if (file.endsWith('.d.ts')) {
          await fs.copyFile(
            path.join(TYPES_SRC_DIR, file),
            path.join(typesDir, file),
          );
        }
      }

      // Register all bundled libraries (with a renamed userSymbol for Parser to test aliasing)
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      const manifest = {
        timeZone: 'Asia/Tokyo',
        exceptionLogging: 'STACKDRIVER',
        runtimeVersion: 'V8',
        dependencies: {
          libraries: bundledLibraries.map((lib) => ({
            userSymbol: lib.id === 'parser' ? 'MyParser' : lib.userSymbol,
            version: '1',
            libraryId: lib.libraryId,
          })),
        },
      };
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify(manifest, null, 2),
        'utf-8',
      );

      await execFileAsync(process.execPath, [
        HELPER_PATH,
        'sync-globals',
        '--appsscript',
        appsscriptPath,
        '--types-dir',
        typesDir,
      ]);
    });

    afterAll(async () => {
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    async function typecheckFixture(fixturePath: string) {
      const typesDir = path.join(tmpDir, 'types', 'dgs');
      const dtsFiles = (await fs.readdir(typesDir))
        .filter((f) => f.endsWith('.d.ts'))
        .map((f) => path.join(typesDir, f));

      const program = api.createProgram([fixturePath, ...dtsFiles], {
        target: ScriptTarget.ES2022,
        lib: ['lib.es2022.d.ts'],
        module: ModuleKind.ESNext,
        moduleResolution: ModuleResolutionKind.Bundler,
        strict: true,
        noEmit: true,
        types: ['google-apps-script'],
        typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
      });

      try {
        const diagnostics = [
          ...program.getSyntacticDiagnostics(),
          ...program.getBindDiagnostics(),
          ...program.getSemanticDiagnostics(),
        ];
        return {
          diagnostics,
          formatted: formatDiagnostics(diagnostics, program),
        };
      } finally {
        program.dispose();
      }
    }

    it('typechecks all 10 bundled libraries via global namespaces (including custom userSymbol)', async () => {
      const fixturePath = path.join(tmpDir, 'positive.ts');
      await fs.writeFile(
        fixturePath,
        `
export function verifyAllBundledLibraries(doGetEvent: GoogleAppsScript.Events.DoGet) {
  // OAuth2
  const oauth = OAuth2.createService('drive')
    .setAuthorizationBaseUrl('https://accounts.google.com/o/oauth2/auth')
    .setTokenUrl('https://oauth2.googleapis.com/token')
    .setPropertyStore(PropertiesService.getUserProperties())
    .setCache(CacheService.getUserCache())
    .setLock(LockService.getUserLock())
    .setTokenFormat(OAuth2.TOKEN_FORMAT.JSON);
  const accessToken: string = oauth.getAccessToken();
  const callbackOk: boolean = oauth.handleCallback(doGetEvent);

  // FirestoreApp
  const firestore = FirestoreApp.getFirestore('svc@proj.iam.gserviceaccount.com', 'key', 'proj');
  const docs = firestore.query('users').Where('active', '==', true).Where('deleted', 'null').Limit(10).Execute();
  const docPath: string | undefined = docs[0]?.path;

  // Cheerio (cheeriogs)
  const $ = Cheerio.load('<div class="item">Hello</div>');
  const text: string = $('.item').first().text();
  const firstElType: string | undefined = $('.item').get(0)?.type;
  $('.item').each(function () {
    $(this).text();
  });
  const mapped: string[] = $('.item').map(() => ['a', 'b']).get();

  // ImgApp
  const blob = Utilities.newBlob('abc', 'image/png', 'sample.png');
  const size = ImgApp.getSize(blob);
  const sizeWidth: number | null = 'Error' in size ? null : size.width;
  const resized = ImgApp.doResize(blob, 400);
  const ocr = ImgApp.extractText(resized.blob, { language: 'ja' });

  // BetterLog
  const log = BetterLog.useSpreadsheet('sheet-id', 'Logs').setLevel('INFO');
  log.info('Loaded %s', text);

  // Parser (renamed userSymbol: MyParser)
  const parsed: string = MyParser.data('<b>ok</b>').from('<b>').to('</b>').build();

  // SlackApp
  const slack = SlackApp.create('xoxb-token');
  const slackRes = slack.chatPostMessage('#general', 'hello', { username: 'bot' });
  const slackToken: string | undefined = slack.saveAccessToken('oauth-code');

  // ChatWorkClient
  const cw = ChatWorkClient.factory({ token: 'cw-token' });
  const cwRes = cw.sendMessage({ room_id: 12345, body: 'hello' });
  const cwTask = cw.sendTask({ room_id: 12345, body: 'task', to_id_list: [101, 102] });

  // SpreadSheetsSQL
  const rows = SpreadSheetsSQL.open('sheet-id', 'Users')
    .select(['id', 'name'])
    .filter('id > 10')
    .orderBy(['id'], true)
    .result<{ id: number; name: string }>();

  // dayjs
  dayjs.dayjs.extend((_opt, DayjsClass) => {
    const _fmt = DayjsClass.prototype.format;
    void _fmt;
  });
  const formatted: string = dayjs.dayjs('2026-12-19').add(1, 'D').format('YYYY/MM/DD');

  Logger.log({ accessToken, callbackOk, docPath, firstElType, mapped, sizeWidth, ocr, parsed, slackRes, slackToken, cwRes, cwTask, rows, formatted });
}
`,
        'utf-8',
      );

      const { diagnostics, formatted } = await typecheckFixture(fixturePath);
      expect(diagnostics, formatted).toHaveLength(0);
    });

    it('rejects invalid argument types and unknown methods (@ts-expect-error)', async () => {
      const negativePath = path.join(tmpDir, 'negative.ts');
      await fs.writeFile(
        negativePath,
        `
export function verifyNegativeCases() {
  // @ts-expect-error serviceName must be string
  OAuth2.createService(123);

  // @ts-expect-error invalid log level
  BetterLog.setLevel('INVALID_LEVEL');

  // @ts-expect-error Parser was bound as MyParser, not Parser
  Parser.data('<b>fail</b>');

  // @ts-expect-error width must be number
  ImgApp.doResize('file-id', '400');

  // @ts-expect-error missing required token property
  ChatWorkClient.factory({});

  // @ts-expect-error select requires column names array
  SpreadSheetsSQL.open('sheet-id', 'Users').select();

  // @ts-expect-error BetterLog does not define getLog()
  BetterLog.useSpreadsheet('sheet-id').getLog();

  // @ts-expect-error removeValueWithPrefixedKey is private upstream
  OAuth2.createService('drive').getStorage().removeValueWithPrefixedKey('k');
}
`,
        'utf-8',
      );

      const { diagnostics, formatted } = await typecheckFixture(negativePath);
      expect(diagnostics, formatted).toHaveLength(0);
    });
  });
});
