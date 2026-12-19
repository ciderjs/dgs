import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const HELPER_PATH = path.join(
  process.cwd(),
  'skills',
  'dgs',
  'scripts',
  'dgs-helper.mjs',
);

describe('dgs-helper.mjs', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgs-helper-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('inspects clasp project even when rootDir is omitted in .clasp.json', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.clasp.json'),
      JSON.stringify({ scriptId: 'abc' }),
    );
    await fs.writeFile(
      path.join(tmpDir, 'appsscript.json'),
      JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
    );
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: {
          vite: '^6.0.0',
          '@types/google-apps-script': '^1.0.84',
        },
      }),
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [HELPER_PATH, 'inspect'],
      {
        cwd: tmpDir,
      },
    );
    const info = JSON.parse(stdout);

    expect(info.clasp).toEqual({ found: true, rootDir: '.' });
    expect(info.appsscript.path).toBe('appsscript.json');
    expect(info.bundlers).toEqual(['vite']);
    expect(info.hasGasTypes).toBe(true);
  });

  it('upserts libraries in appsscript.json without clobbering existing fields', async () => {
    const appsscriptPath = path.join(tmpDir, 'appsscript.json');
    await fs.writeFile(
      appsscriptPath,
      JSON.stringify({
        timeZone: 'Asia/Tokyo',
        oauthScopes: [
          'https://www.googleapis.com/auth/script.external_request',
        ],
        runtimeVersion: 'V8',
      }),
    );

    // Add
    await execFileAsync(process.execPath, [
      HELPER_PATH,
      'upsert-manifest',
      '--appsscript',
      appsscriptPath,
      '--symbol',
      'OAuth2',
      '--id',
      '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      '--version',
      '42',
    ]);

    // Update version & symbol
    await execFileAsync(process.execPath, [
      HELPER_PATH,
      'upsert-manifest',
      '--appsscript',
      appsscriptPath,
      '--symbol',
      'MyOAuth2',
      '--id',
      '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      '--version',
      '43',
    ]);

    const updated = JSON.parse(await fs.readFile(appsscriptPath, 'utf-8'));
    expect(updated.oauthScopes).toEqual([
      'https://www.googleapis.com/auth/script.external_request',
    ]);
    expect(updated.dependencies.libraries).toEqual([
      {
        userSymbol: 'MyOAuth2',
        version: '43',
        libraryId: '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      },
    ]);
  });

  it('sync-globals binds matched libraries by libraryId and reports unmatched entries', async () => {
    const appsscriptPath = path.join(tmpDir, 'appsscript.json');
    const typesDir = path.join(tmpDir, 'types', 'dgs');
    await fs.mkdir(typesDir, { recursive: true });

    await fs.writeFile(
      path.join(typesDir, 'oauth2.d.ts'),
      `declare namespace GoogleAppsScript {
  namespace Libraries {
    /** @scriptId 1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF */
    namespace OAuth2 {
      function createService(name: string): unknown;
    }
  }
}
`,
    );

    await fs.writeFile(
      appsscriptPath,
      JSON.stringify({
        dependencies: {
          libraries: [
            {
              userSymbol: 'CustomOAuth',
              version: '43',
              libraryId:
                '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
            },
            {
              userSymbol: 'UnknownLib',
              version: '1',
              libraryId: 'unknown-script-id',
            },
          ],
        },
      }),
    );

    const { stdout } = await execFileAsync(process.execPath, [
      HELPER_PATH,
      'sync-globals',
      '--appsscript',
      appsscriptPath,
      '--types-dir',
      typesDir,
    ]);
    const result = JSON.parse(stdout);

    expect(result.bindings).toEqual([
      {
        userSymbol: 'CustomOAuth',
        canonicalNamespace: 'OAuth2',
        sourceFile: 'oauth2.d.ts',
      },
    ]);
    expect(result.unmatched).toEqual([
      {
        userSymbol: 'UnknownLib',
        libraryId: 'unknown-script-id',
      },
    ]);

    const globalsContent = await fs.readFile(
      path.join(typesDir, 'globals.d.ts'),
      'utf-8',
    );
    expect(globalsContent).toContain(
      'declare const CustomOAuth: typeof GoogleAppsScript.Libraries.OAuth2;',
    );
  });

  it('parses JSONC tsconfig files with comments and trailing commas', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'tsconfig.json'),
      `{
  // Line comment with https://example.com
  "compilerOptions": {
    /* Block comment */
    "types": ["google-apps-script",],
    "typeRoots": ["./node_modules/@types",],
  },
  "include": ["src", "types",],
}
`,
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [HELPER_PATH, 'inspect'],
      { cwd: tmpDir },
    );
    const info = JSON.parse(stdout);
    expect(info.tsconfigs['tsconfig.json']).toEqual({
      include: ['src', 'types'],
      exclude: null,
      types: ['google-apps-script'],
      typeRoots: ['./node_modules/@types'],
    });
  });

  it('rejects required flags that have no value in upsert-manifest', async () => {
    const appsscriptPath = path.join(tmpDir, 'appsscript.json');
    const initial = JSON.stringify({ timeZone: 'Asia/Tokyo' });
    await fs.writeFile(appsscriptPath, initial);

    await expect(
      execFileAsync(process.execPath, [
        HELPER_PATH,
        'upsert-manifest',
        '--appsscript',
        appsscriptPath,
        '--symbol',
        'OAuth2',
        '--id',
        '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
        '--version',
      ]),
    ).rejects.toThrow();

    expect(await fs.readFile(appsscriptPath, 'utf-8')).toBe(initial);
  });

  it('reports parseError for tsconfig with an unterminated block comment', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'tsconfig.json'),
      '{"include": ["src"]} /* unclosed comment',
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [HELPER_PATH, 'inspect'],
      { cwd: tmpDir },
    );
    const info = JSON.parse(stdout);
    expect(info.tsconfigs['tsconfig.json']).toEqual({ parseError: true });
  });

  it('clears developmentMode when upsert-manifest updates without --dev', async () => {
    const appsscriptPath = path.join(tmpDir, 'appsscript.json');
    await fs.writeFile(
      appsscriptPath,
      JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
    );

    await execFileAsync(process.execPath, [
      HELPER_PATH,
      'upsert-manifest',
      '--appsscript',
      appsscriptPath,
      '--symbol',
      'OAuth2',
      '--id',
      '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      '--version',
      '42',
      '--dev',
    ]);

    await execFileAsync(process.execPath, [
      HELPER_PATH,
      'upsert-manifest',
      '--appsscript',
      appsscriptPath,
      '--symbol',
      'OAuth2',
      '--id',
      '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      '--version',
      '43',
    ]);

    const updated = JSON.parse(await fs.readFile(appsscriptPath, 'utf-8'));
    expect(updated.dependencies.libraries).toEqual([
      {
        userSymbol: 'OAuth2',
        version: '43',
        libraryId: '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      },
    ]);
  });

  it('does not override a conflicting libraryId via name fallback in sync-globals', async () => {
    const appsscriptPath = path.join(tmpDir, 'appsscript.json');
    const typesDir = path.join(tmpDir, 'types', 'dgs');
    await fs.mkdir(typesDir, { recursive: true });

    await fs.writeFile(
      path.join(typesDir, 'oauth2.d.ts'),
      `declare namespace GoogleAppsScript {
  namespace Libraries {
    /** @scriptId 1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF */
    namespace OAuth2 {
      function createService(name: string): unknown;
    }
  }
}
`,
    );

    await fs.writeFile(
      appsscriptPath,
      JSON.stringify({
        dependencies: {
          libraries: [
            {
              userSymbol: 'OAuth2',
              version: '1',
              libraryId: 'private-conflicting-script-id',
            },
          ],
        },
      }),
    );

    const { stdout } = await execFileAsync(process.execPath, [
      HELPER_PATH,
      'sync-globals',
      '--appsscript',
      appsscriptPath,
      '--types-dir',
      typesDir,
    ]);
    const result = JSON.parse(stdout);

    expect(result.bindings).toEqual([]);
    expect(result.unmatched).toEqual([
      {
        userSymbol: 'OAuth2',
        libraryId: 'private-conflicting-script-id',
      },
    ]);
  });
});
