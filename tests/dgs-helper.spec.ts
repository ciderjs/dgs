import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

    expect(info.clasp).toEqual({
      found: true,
      rootDir: '.',
      rootDirIsBuildOutput: false,
    });
    expect(info.appsscript.path).toBe('appsscript.json');
    expect(info.appsscript.sourceCandidates).toEqual(['appsscript.json']);
    expect(info.appsscript.artifactPaths).toEqual([]);
    expect(info.bundlers).toEqual(['vite']);
    expect(info.hasGasTypes).toBe(true);
    expect(info.warnings).toEqual([]);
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

  it('preserves developmentMode unless --dev or --no-dev is explicitly specified', async () => {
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

    const preserved = JSON.parse(await fs.readFile(appsscriptPath, 'utf-8'));
    expect(preserved.dependencies.libraries).toEqual([
      {
        userSymbol: 'OAuth2',
        version: '43',
        libraryId: '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
        developmentMode: true,
      },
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
      '--no-dev',
    ]);

    const cleared = JSON.parse(await fs.readFile(appsscriptPath, 'utf-8'));
    expect(cleared.dependencies.libraries).toEqual([
      {
        userSymbol: 'OAuth2',
        version: '43',
        libraryId: '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
      },
    ]);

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
        '44',
        '--dev',
        '--no-dev',
      ]),
    ).rejects.toThrow();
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

  describe('canonical appsscript.json discovery and build output guardrails', () => {
    async function writeJson(relPath: string, data: unknown) {
      const fullPath = path.join(tmpDir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, JSON.stringify(data, null, 2));
      return fullPath;
    }

    async function runInspect() {
      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      return JSON.parse(stdout);
    }

    it('finds server/appsscript.json when rootDir is dist and project is unbuilt', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: 'dist' });
      await writeJson('server/appsscript.json', {
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'OAuth2', libraryId: 'oauth-id', version: '43' },
          ],
        },
      });

      const info = await runInspect();
      expect(info.clasp).toEqual({
        found: true,
        rootDir: 'dist',
        rootDirIsBuildOutput: true,
      });
      expect(info.appsscript.path).toBe('server/appsscript.json');
      expect(info.appsscript.sourceCandidates).toEqual([
        'server/appsscript.json',
      ]);
      expect(info.appsscript.artifactPaths).toEqual([]);
      expect(info.appsscript.libraries).toEqual([
        { userSymbol: 'OAuth2', libraryId: 'oauth-id', version: '43' },
      ]);
      expect(info.warnings).toEqual([]);
    });

    it('prefers server/appsscript.json over built dist/appsscript.json using POSIX paths', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: './dist' });
      await writeJson('server/appsscript.json', {
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'Canonical', libraryId: 'canon-id', version: '2' },
          ],
        },
      });
      await writeJson('dist/appsscript.json', {
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'Stale', libraryId: 'stale-id', version: '1' },
          ],
        },
      });

      const info = await runInspect();
      expect(info.clasp).toEqual({
        found: true,
        rootDir: 'dist',
        rootDirIsBuildOutput: true,
      });
      expect(info.appsscript.path).toBe('server/appsscript.json');
      expect(info.appsscript.sourceCandidates).toEqual([
        'server/appsscript.json',
      ]);
      expect(info.appsscript.artifactPaths).toEqual(['dist/appsscript.json']);
      expect(info.appsscript.libraries).toEqual([
        { userSymbol: 'Canonical', libraryId: 'canon-id', version: '2' },
      ]);
    });

    it('finds src/appsscript.json, public/appsscript.json, and root appsscript.json when rootDir is dist', async () => {
      for (const rel of [
        'src/appsscript.json',
        'public/appsscript.json',
        'appsscript.json',
      ]) {
        const subDir = await fs.mkdtemp(
          path.join(os.tmpdir(), 'dgs-helper-layout-'),
        );
        try {
          await fs.writeFile(
            path.join(subDir, '.clasp.json'),
            JSON.stringify({ scriptId: 'abc', rootDir: 'dist' }),
          );
          const manifestAbs = path.join(subDir, rel);
          await fs.mkdir(path.dirname(manifestAbs), { recursive: true });
          await fs.writeFile(
            manifestAbs,
            JSON.stringify({ timeZone: 'Asia/Tokyo' }),
          );
          await fs.mkdir(path.join(subDir, 'dist'), { recursive: true });
          await fs.writeFile(
            path.join(subDir, 'dist', 'appsscript.json'),
            JSON.stringify({ timeZone: 'UTC' }),
          );

          const { stdout } = await execFileAsync(
            process.execPath,
            [HELPER_PATH, 'inspect'],
            { cwd: subDir },
          );
          const info = JSON.parse(stdout);
          expect(info.appsscript.path).toBe(rel);
          expect(info.appsscript.artifactPaths).toEqual([
            'dist/appsscript.json',
          ]);
        } finally {
          await fs.rm(subDir, { recursive: true, force: true });
        }
      }
    });

    it('prioritizes non-build clasp rootDir over other source directories', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: './gas' });
      await writeJson('server/appsscript.json', { timeZone: 'UTC' });
      await writeJson('gas/appsscript.json', { timeZone: 'Asia/Tokyo' });

      const info = await runInspect();
      expect(info.clasp).toEqual({
        found: true,
        rootDir: 'gas',
        rootDirIsBuildOutput: false,
      });
      expect(info.appsscript.path).toBe('gas/appsscript.json');
      expect(info.appsscript.sourceCandidates).toEqual([
        'gas/appsscript.json',
        'server/appsscript.json',
      ]);
      expect(info.warnings).toHaveLength(1);
    });

    it('prioritizes root appsscript.json when clasp rootDir is "."', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: '.' });
      await writeJson('appsscript.json', {
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'RootLib', libraryId: 'root-id', version: '1' },
          ],
        },
      });
      await writeJson('server/appsscript.json', { timeZone: 'UTC' });

      const info = await runInspect();
      expect(info.clasp).toEqual({
        found: true,
        rootDir: '.',
        rootDirIsBuildOutput: false,
      });
      expect(info.appsscript.path).toBe('appsscript.json');
      expect(info.appsscript.sourceCandidates).toEqual([
        'appsscript.json',
        'server/appsscript.json',
      ]);
      expect(info.appsscript.libraries).toEqual([
        { userSymbol: 'RootLib', libraryId: 'root-id', version: '1' },
      ]);
    });

    it('discovers readable symlinked appsscript.json in rootDir "."', async (ctx) => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: '.' });
      const targetPath = await writeJson('canonical.json', {
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'LinkedLib', libraryId: 'linked-id', version: '2' },
          ],
        },
      });
      const linkPath = path.join(tmpDir, 'appsscript.json');
      try {
        await fs.symlink(targetPath, linkPath, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip();
          return;
        }
        throw err;
      }

      const info = await runInspect();
      expect(info.appsscript.path).toBe('appsscript.json');
      expect(info.appsscript.libraries).toEqual([
        { userSymbol: 'LinkedLib', libraryId: 'linked-id', version: '2' },
      ]);
    });

    it('classifies symlink pointing to build output manifest as artifact and blocks upsert-manifest', async (ctx) => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: '.' });
      const distManifest = await writeJson('dist/appsscript.json', {
        timeZone: 'Asia/Tokyo',
      });
      const linkPath = path.join(tmpDir, 'appsscript.json');
      try {
        await fs.symlink(distManifest, linkPath, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip();
          return;
        }
        throw err;
      }

      const info = await runInspect();
      expect(info.appsscript.path).toBeNull();
      expect(info.appsscript.sourceCandidates).toEqual([]);
      expect(info.appsscript.artifactPaths).toEqual([
        'appsscript.json',
        'dist/appsscript.json',
      ]);

      await expect(
        execFileAsync(process.execPath, [
          HELPER_PATH,
          'upsert-manifest',
          '--appsscript',
          linkPath,
          '--symbol',
          'OAuth2',
          '--id',
          '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
          '--version',
          '43',
        ]),
      ).rejects.toThrow();
    });

    it('returns null and warns when only build output manifest exists', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: 'dist' });
      await writeJson('dist/appsscript.json', { timeZone: 'Asia/Tokyo' });

      const info = await runInspect();
      expect(info.clasp.rootDirIsBuildOutput).toBe(true);
      expect(info.appsscript.path).toBeNull();
      expect(info.appsscript.sourceCandidates).toEqual([]);
      expect(info.appsscript.artifactPaths).toEqual(['dist/appsscript.json']);
      expect(info.warnings[0]).toContain('dist/appsscript.json');
    });

    it('detects custom build output dirs via .gitignore and tsconfig outDir', async () => {
      await writeJson('.clasp.json', {
        scriptId: 'abc',
        rootDir: 'deploy-bundle',
      });
      await fs.writeFile(
        path.join(tmpDir, '.gitignore'),
        'node_modules/\ndeploy-bundle/*\n*.json\n',
      );
      await writeJson('server/appsscript.json', { timeZone: 'Asia/Tokyo' });
      await writeJson('deploy-bundle/appsscript.json', { timeZone: 'UTC' });
      await writeJson('ts-out/appsscript.json', { timeZone: 'UTC' });
      await writeJson('tsconfig.json', {
        compilerOptions: {
          outDir: './ts-out',
        },
      });

      const info = await runInspect();
      expect(info.clasp.rootDirIsBuildOutput).toBe(true);
      expect(info.appsscript.path).toBe('server/appsscript.json');
      expect(info.appsscript.artifactPaths).toEqual([
        'deploy-bundle/appsscript.json',
        'ts-out/appsscript.json',
      ]);
    });

    it('prioritizes source manifest inside GAS tsconfig scope and discovers referenced/subdir tsconfigs', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: 'dist' });
      await writeJson('tsconfig.json', {
        files: [],
        references: [{ path: './tsconfig.gas.json' }],
      });
      await writeJson('tsconfig.gas.json', {
        compilerOptions: { types: ['google-apps-script'], outDir: './dist' },
        include: ['src/gas/**/*.ts'],
        exclude: ['**/*.spec.*'],
      });
      await writeJson('src/gas/tsconfig.json', {
        compilerOptions: { types: ['google-apps-script'] },
      });
      await writeJson('public/appsscript.json', { timeZone: 'UTC' });
      await writeJson('src/gas/appsscript.json', { timeZone: 'Asia/Tokyo' });

      const info = await runInspect();
      expect(info.appsscript.path).toBe('src/gas/appsscript.json');
      expect(Object.keys(info.tsconfigs).sort()).toEqual([
        'src/gas/tsconfig.json',
        'tsconfig.gas.json',
        'tsconfig.json',
      ]);
    });

    it('does not flag gitignored root appsscript.json or allowlisted src/ as build output', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: 'src' });
      await fs.writeFile(
        path.join(tmpDir, '.gitignore'),
        '/*\n!/src/\n!appsscript.json\n',
      );
      await writeJson('src/appsscript.json', { timeZone: 'Asia/Tokyo' });

      const info = await runInspect();
      expect(info.clasp.rootDirIsBuildOutput).toBe(false);
      expect(info.appsscript.path).toBe('src/appsscript.json');
      expect(info.appsscript.artifactPaths).toEqual([]);
    });

    it('refuses upsert-manifest on build output manifest and allows override with --force', async () => {
      await writeJson('.clasp.json', { scriptId: 'abc', rootDir: 'dist' });
      await writeJson('server/appsscript.json', { timeZone: 'Asia/Tokyo' });
      const distManifest = await writeJson('dist/appsscript.json', {
        timeZone: 'Asia/Tokyo',
      });
      const initialDist = await fs.readFile(distManifest, 'utf-8');

      let capturedStderr = '';
      try {
        await execFileAsync(process.execPath, [
          HELPER_PATH,
          'upsert-manifest',
          '--appsscript',
          distManifest,
          '--symbol',
          'OAuth2',
          '--id',
          '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
          '--version',
          '43',
        ]);
        expect.fail('Expected upsert-manifest to reject build output path');
      } catch (err) {
        capturedStderr = (err as { stderr: string }).stderr;
      }

      const payload = JSON.parse(capturedStderr);
      expect(payload.canonicalPath).toBe('server/appsscript.json');
      expect(await fs.readFile(distManifest, 'utf-8')).toBe(initialDist);

      const { stdout } = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'upsert-manifest',
        '--appsscript',
        distManifest,
        '--symbol',
        'OAuth2',
        '--id',
        '1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF',
        '--version',
        '43',
        '--force',
      ]);
      const forcedResult = JSON.parse(stdout);
      expect(forcedResult.forced).toBe(true);
      const updated = JSON.parse(await fs.readFile(distManifest, 'utf-8'));
      expect(updated.dependencies.libraries).toHaveLength(1);
    });
  });

  describe('versions, input validation, strict sync, and inspect accuracy', () => {
    it('executes local clasp bin safely in paths with spaces without DEP0190', async () => {
      const spacedProjectDir = path.join(tmpDir, 'project with spaces');
      const claspPkgDir = path.join(
        spacedProjectDir,
        'node_modules',
        '@google',
        'clasp',
      );
      await fs.mkdir(claspPkgDir, { recursive: true });
      await fs.writeFile(
        path.join(claspPkgDir, 'package.json'),
        JSON.stringify({
          name: '@google/clasp',
          bin: { clasp: './cli.mjs' },
        }),
      );
      await fs.writeFile(
        path.join(claspPkgDir, 'cli.mjs'),
        `import fs from 'node:fs';
const args = process.argv.slice(2);
const projIdx = args.indexOf('--project');
if (args[0] !== 'versions' || projIdx < 0 || !fs.existsSync(args[projIdx + 1])) {
  console.error('invalid args', args);
  process.exit(1);
}
console.log('10 - Tenth\\n2 - Second\\n1 - Initial');
`,
      );

      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'versions', 'valid_Script-Id123'],
        { cwd: spacedProjectDir },
      );

      expect(stderr).not.toContain('DEP0190');
      expect(JSON.parse(stdout)).toEqual({
        schemaVersion: 1,
        scriptId: 'valid_Script-Id123',
        hasDeployedVersions: true,
        latest: { version: '10', description: 'Tenth' },
        versions: [
          { version: '1', description: 'Initial' },
          { version: '2', description: 'Second' },
          { version: '10', description: 'Tenth' },
        ],
      });
    });

    it('reports hasDeployedVersions=false and message when a library has no deployed versions', async () => {
      const claspPkgDir = path.join(tmpDir, 'node_modules', '@google', 'clasp');
      await fs.mkdir(claspPkgDir, { recursive: true });
      await fs.writeFile(
        path.join(claspPkgDir, 'package.json'),
        JSON.stringify({
          name: '@google/clasp',
          bin: { clasp: './cli.mjs' },
        }),
      );
      await fs.writeFile(
        path.join(claspPkgDir, 'cli.mjs'),
        `console.log('No deployed versions of script.');\n`,
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'versions', 'unversioned_Lib-1'],
        { cwd: tmpDir },
      );

      expect(JSON.parse(stdout)).toEqual({
        schemaVersion: 1,
        scriptId: 'unversioned_Lib-1',
        hasDeployedVersions: false,
        latest: null,
        versions: [],
        message: 'No deployed versions of script.',
      });
    });

    it('surfaces stderr and exitCode diagnostics on stderr when clasp versions fails', async () => {
      const claspPkgDir = path.join(tmpDir, 'node_modules', '@google', 'clasp');
      await fs.mkdir(claspPkgDir, { recursive: true });
      await fs.writeFile(
        path.join(claspPkgDir, 'package.json'),
        JSON.stringify({
          name: '@google/clasp',
          bin: { clasp: './cli.mjs' },
        }),
      );
      await fs.writeFile(
        path.join(claspPkgDir, 'cli.mjs'),
        `console.error('Error: Not logged in.'); process.exit(2);\n`,
      );

      let failedErr: {
        stdout?: string;
        stderr?: string;
        code?: number;
      } | null = null;
      try {
        await execFileAsync(
          process.execPath,
          [HELPER_PATH, 'versions', 'private_Lib-1', '--timeout', '5000'],
          { cwd: tmpDir },
        );
      } catch (err) {
        failedErr = err as { stdout?: string; stderr?: string; code?: number };
      }

      expect(failedErr).not.toBeNull();
      expect(failedErr?.code).toBe(1);
      expect(failedErr?.stdout?.trim() ?? '').toBe('');
      const parsed = JSON.parse(failedErr?.stderr ?? '{}');
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.scriptId).toBe('private_Lib-1');
      expect(parsed.exitCode).toBe(2);
      expect(parsed.killed).toBe(false);
      expect(parsed.stderr).toContain('Not logged in.');
    });

    it('rejects invalid --timeout in versions command', async () => {
      for (const badTimeout of ['0', '2147483648', '999999999999999999999']) {
        let failedErr: { stderr?: string; code?: number } | null = null;
        try {
          await execFileAsync(process.execPath, [
            HELPER_PATH,
            'versions',
            'valid_Lib-1',
            '--timeout',
            badTimeout,
          ]);
        } catch (err) {
          failedErr = err as { stderr?: string; code?: number };
        }
        expect(failedErr).not.toBeNull();
        expect(failedErr?.code).toBe(1);
        expect(JSON.parse(failedErr?.stderr ?? '{}').error).toContain(
          'Invalid --timeout',
        );
      }
    });

    it('rejects invalid scriptId in versions command', async () => {
      await expect(
        execFileAsync(process.execPath, [
          HELPER_PATH,
          'versions',
          'bad id; echo pwn',
        ]),
      ).rejects.toThrow();
    });

    it('rejects invalid symbols, IDs, versions, and duplicate userSymbols in upsert-manifest', async () => {
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      const initial = JSON.stringify({
        timeZone: 'Asia/Tokyo',
        dependencies: {
          libraries: [
            { userSymbol: 'OAuth2', libraryId: 'existing-id-1', version: '42' },
          ],
        },
      });
      await fs.writeFile(appsscriptPath, initial);

      const invalidCases = [
        [
          '--symbol',
          'Foo; declare const Hack: any',
          '--id',
          'id-2',
          '--version',
          '1',
        ],
        ['--symbol', 'bad symbol', '--id', 'id-2', '--version', '1'],
        ['--symbol', '123abc', '--id', 'id-2', '--version', '1'],
        ['--symbol', 'class', '--id', 'id-2', '--version', '1'],
        ['--symbol', 'GoodName', '--id', 'bad id', '--version', '1'],
        ['--symbol', 'GoodName', '--id', 'id-2', '--version', 'abc'],
        ['--symbol', 'GoodName', '--id', 'id-2', '--version', '-1'],
        ['--symbol', 'OAuth2', '--id', 'different-id-2', '--version', '1'],
      ];

      for (const extraArgs of invalidCases) {
        await expect(
          execFileAsync(process.execPath, [
            HELPER_PATH,
            'upsert-manifest',
            '--appsscript',
            appsscriptPath,
            ...extraArgs,
          ]),
        ).rejects.toThrow();
      }

      expect(await fs.readFile(appsscriptPath, 'utf-8')).toBe(initial);
    });

    it('rejects invalid entries and duplicate userSymbols in sync-globals without writing globals.d.ts', async () => {
      const typesDir = path.join(tmpDir, 'types', 'dgs');
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      const invalidManifests = [
        {
          dependencies: {
            libraries: [
              {
                userSymbol: 'Bad; declare const Inject: unknown',
                libraryId: 'lib-1',
                version: '1',
              },
            ],
          },
        },
        {
          dependencies: {
            libraries: [
              { userSymbol: 'default', libraryId: 'lib-1', version: '1' },
            ],
          },
        },
        {
          dependencies: {
            libraries: [
              { userSymbol: 'ValidLib', libraryId: 'bad id', version: '1' },
            ],
          },
        },
        {
          dependencies: {
            libraries: [
              { userSymbol: 'ValidLib', libraryId: 'lib-1', version: 'v1' },
            ],
          },
        },
        {
          dependencies: {
            libraries: [
              { userSymbol: 'DupLib', libraryId: 'lib-1', version: '1' },
              { userSymbol: 'DupLib', libraryId: 'lib-2', version: '2' },
            ],
          },
        },
      ];

      for (const manifest of invalidManifests) {
        await fs.writeFile(appsscriptPath, JSON.stringify(manifest));
        await expect(
          execFileAsync(process.execPath, [
            HELPER_PATH,
            'sync-globals',
            '--appsscript',
            appsscriptPath,
            '--types-dir',
            typesDir,
          ]),
        ).rejects.toThrow();
      }

      await expect(
        fs.access(path.join(typesDir, 'globals.d.ts')),
      ).rejects.toThrow();
    });

    it('supports --strict in sync-globals without changing default exit 0 behavior', async () => {
      const typesDir = path.join(tmpDir, 'types', 'dgs');
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      await fs.mkdir(typesDir, { recursive: true });
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `declare namespace GoogleAppsScript {
  namespace Libraries {
    /** @scriptId oauth-id-1 */
    namespace OAuth2 {}
  }
}
`,
      );
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({
          dependencies: {
            libraries: [
              { userSymbol: 'OAuth2', libraryId: 'oauth-id-1', version: '43' },
              { userSymbol: 'Missing', libraryId: 'missing-id', version: '1' },
            ],
          },
        }),
      );

      // Default mode succeeds (exit 0) and writes matched bindings.
      const defaultRun = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'sync-globals',
        '--appsscript',
        appsscriptPath,
        '--types-dir',
        typesDir,
      ]);
      expect(JSON.parse(defaultRun.stdout).unmatched).toHaveLength(1);
      await fs.unlink(path.join(typesDir, 'globals.d.ts'));

      // Strict mode fails (exit 1) and does not write globals.d.ts.
      await expect(
        execFileAsync(process.execPath, [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          appsscriptPath,
          '--types-dir',
          typesDir,
          '--strict',
        ]),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(typesDir, 'globals.d.ts')),
      ).rejects.toThrow();

      // Strict mode succeeds when all libraries match.
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({
          dependencies: {
            libraries: [
              { userSymbol: 'OAuth2', libraryId: 'oauth-id-1', version: '43' },
            ],
          },
        }),
      );
      const strictOk = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'sync-globals',
        '--appsscript',
        appsscriptPath,
        '--types-dir',
        typesDir,
        '--strict',
      ]);
      expect(JSON.parse(strictOk.stdout).unmatched).toEqual([]);
      const generated = await fs.readFile(
        path.join(typesDir, 'globals.d.ts'),
        'utf-8',
      );
      expect(generated).toContain(
        'declare const OAuth2: typeof GoogleAppsScript.Libraries.OAuth2;',
      );
    });

    it('reports parseError for malformed .clasp.json and appsscript.json in inspect', async () => {
      await fs.writeFile(path.join(tmpDir, '.clasp.json'), '{ invalid json');
      await fs.writeFile(path.join(tmpDir, 'appsscript.json'), '{ broken');

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const info = JSON.parse(stdout);
      expect(info.clasp.found).toBe(true);
      expect(info.clasp.parseError).toBe(true);
      expect(info.appsscript.path).toBe('appsscript.json');
      expect(info.appsscript.parseError).toBe(true);
      expect(info.warnings.length).toBeGreaterThanOrEqual(2);
    });

    it('ignores a directory named appsscript.json at configured rootDir and discovers nested manifests', async () => {
      await fs.writeFile(
        path.join(tmpDir, '.clasp.json'),
        JSON.stringify({ scriptId: 'abc', rootDir: 'server' }),
      );
      const nestedManifest = path.join(
        tmpDir,
        'server',
        'appsscript.json',
        'appsscript.json',
      );
      await fs.mkdir(path.dirname(nestedManifest), { recursive: true });
      await fs.writeFile(
        nestedManifest,
        JSON.stringify({ timeZone: 'Asia/Tokyo' }),
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const info = JSON.parse(stdout);
      expect(info.appsscript.path).toBe(
        'server/appsscript.json/appsscript.json',
      );
      expect(info.appsscript.sourceCandidates).toEqual([
        'server/appsscript.json/appsscript.json',
      ]);
    });

    it('evaluates .claspignore comments, negations, and allowlists for ignoresDts', async () => {
      const cases = [
        { content: '# **/*.d.ts\n', expected: false },
        { content: '**/*.d.ts\n!**/*.d.ts\n', expected: false },
        { content: '**/*.d.ts\n!types/dgs/**/*.d.ts\n', expected: false },
        { content: 'types/**\n!types/dgs/**/*.d.ts\n', expected: false },
        {
          content: '**/**\n!types/\n!types/dgs/\n!types/dgs/**/*.d.ts\n',
          expected: false,
        },
        { content: '*.d.ts\n', expected: true },
        { content: 'types/\n', expected: true },
        { content: 'types/\n!types/\n', expected: false },
        { content: 'types/dgs/\n', expected: true },
        { content: '**/*.d.ts\n!types/\n', expected: true },
        { content: '**/**\n!**/*.js\n', expected: true },
      ];

      for (const testCase of cases) {
        await fs.writeFile(path.join(tmpDir, '.claspignore'), testCase.content);
        const { stdout } = await execFileAsync(
          process.execPath,
          [HELPER_PATH, 'inspect'],
          { cwd: tmpDir },
        );
        const info = JSON.parse(stdout);
        expect(info.claspIgnore, testCase.content).toEqual({
          found: true,
          ignoresDts: testCase.expected,
        });
      }
    });

    it('warns when a GAS tsconfig mixes DOM lib or frontend and server directories', async () => {
      await fs.writeFile(
        path.join(tmpDir, 'tsconfig.app.json'),
        JSON.stringify({
          compilerOptions: {
            lib: ['ES2023', 'DOM'],
            types: ['google-apps-script'],
          },
          include: ['src', 'server'],
        }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'appsscript.json'),
        JSON.stringify({ timeZone: 'Asia/Tokyo' }),
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const info = JSON.parse(stdout);
      expect(
        info.warnings.some(
          (w: string) =>
            w.includes('tsconfig.app.json') &&
            w.includes('mix GAS types with browser/frontend scope'),
        ),
      ).toBe(true);
    });

    it('does not warn when a GAS tsconfig only includes src/server without DOM lib', async () => {
      await fs.writeFile(
        path.join(tmpDir, 'tsconfig.gas.json'),
        JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            types: ['google-apps-script'],
          },
          include: ['src/server/**/*.ts'],
        }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'appsscript.json'),
        JSON.stringify({ timeZone: 'Asia/Tokyo' }),
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const info = JSON.parse(stdout);
      expect(
        info.warnings.some((w: string) =>
          w.includes('mix GAS types with browser/frontend scope'),
        ),
      ).toBe(false);
    });

    it('preserves single-hyphen path operands for value-taking flags', async () => {
      const manifestPath = path.join(tmpDir, '-manifest.json');
      const typesDir = path.join(tmpDir, 'types');
      await fs.mkdir(typesDir, { recursive: true });
      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          dependencies: {
            libraries: [
              { userSymbol: 'OAuth2', libraryId: 'oauth-id-1', version: '43' },
            ],
          },
        }),
      );
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `/** @scriptId oauth-id-1 */\ndeclare namespace GoogleAppsScript { namespace Libraries { namespace OAuth2 { function createService(name: string): void; } } }\n`,
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          '-manifest.json',
          '--types-dir',
          'types',
        ],
        { cwd: tmpDir },
      );
      expect(JSON.parse(stdout).bindings).toHaveLength(1);
    });

    it('supports --help/-h and rejects unknown flags', async () => {
      const topHelp = await execFileAsync(process.execPath, [
        HELPER_PATH,
        '--help',
      ]);
      expect(topHelp.stdout).toContain('Usage: dgs-helper.mjs');

      const subHelp = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'inspect',
        '-h',
      ]);
      expect(subHelp.stdout).toContain('Usage: dgs-helper.mjs');

      await expect(
        execFileAsync(process.execPath, [
          HELPER_PATH,
          'inspect',
          '--unknown-flag',
        ]),
      ).rejects.toThrow();
    });

    it('supports --cwd across inspect, upsert-manifest, and sync-globals', async () => {
      const projectDir = path.join(tmpDir, 'nested-project');
      const serverDir = path.join(projectDir, 'server');
      const typesDir = path.join(serverDir, 'types', 'dgs');
      await fs.mkdir(typesDir, { recursive: true });
      await fs.writeFile(
        path.join(serverDir, 'appsscript.json'),
        JSON.stringify({ timeZone: 'Asia/Tokyo' }),
      );
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `/** @scriptId oauth-id-cwd */\ndeclare namespace GoogleAppsScript { namespace Libraries { namespace OAuth2 { function createService(name: string): void; } } }\n`,
      );

      const inspectRes = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'inspect',
        '--cwd',
        projectDir,
      ]);
      expect(JSON.parse(inspectRes.stdout).appsscript.path).toBe(
        'server/appsscript.json',
      );

      await execFileAsync(process.execPath, [
        HELPER_PATH,
        'upsert-manifest',
        '--cwd',
        projectDir,
        '--appsscript',
        'server/appsscript.json',
        '--symbol',
        'OAuth2',
        '--id',
        'oauth-id-cwd',
        '--version',
        '43',
      ]);

      const syncRes = await execFileAsync(process.execPath, [
        HELPER_PATH,
        'sync-globals',
        '--cwd',
        projectDir,
        '--appsscript',
        'server/appsscript.json',
        '--types-dir',
        'server/types/dgs',
      ]);
      const syncJson = JSON.parse(syncRes.stdout);
      expect(syncJson.schemaVersion).toBe(1);
      expect(syncJson.outPath).toBe('server/types/dgs/globals.d.ts');
      expect(syncJson.bindings).toHaveLength(1);
      expect(syncJson.unmatched).toEqual([]);
      const generated = await fs.readFile(
        path.join(typesDir, 'globals.d.ts'),
        'utf-8',
      );
      expect(generated).toContain(
        'declare const OAuth2: typeof GoogleAppsScript.Libraries.OAuth2;',
      );
    });

    it('emits schemaVersion=1 and relative POSIX paths for Windows-style path inputs', async () => {
      const serverDir = path.join(tmpDir, 'server');
      const typesDir = path.join(serverDir, 'types', 'dgs');
      await fs.mkdir(typesDir, { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, '.clasp.json'),
        JSON.stringify({ scriptId: 'win-proj', rootDir: '.\\dist' }),
      );
      await fs.writeFile(
        path.join(serverDir, 'appsscript.json'),
        JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
      );
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `/** @scriptId oauth-id-win */\ndeclare namespace GoogleAppsScript { namespace Libraries { namespace OAuth2 { function createService(name: string): void; } } }\n`,
      );

      const inspectRes = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const inspectJson = JSON.parse(inspectRes.stdout);
      expect(inspectJson.schemaVersion).toBe(1);
      expect(inspectJson.clasp.rootDir).toBe('dist');
      expect(inspectJson.clasp.rootDirIsBuildOutput).toBe(true);
      expect(inspectJson.appsscript.path).toBe('server/appsscript.json');

      const manifestArg =
        process.platform === 'win32'
          ? 'server\\appsscript.json'
          : 'server/appsscript.json';
      const typesDirArg =
        process.platform === 'win32'
          ? 'server\\types\\dgs'
          : 'server/types/dgs';

      const upsertRes = await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'upsert-manifest',
          '--appsscript',
          manifestArg,
          '--symbol',
          'OAuth2',
          '--id',
          'oauth-id-win',
          '--version',
          '43',
        ],
        { cwd: tmpDir },
      );
      const upsertJson = JSON.parse(upsertRes.stdout);
      expect(upsertJson.schemaVersion).toBe(1);
      expect(upsertJson.appsscript).toBe('server/appsscript.json');

      const syncRes = await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          manifestArg,
          '--types-dir',
          typesDirArg,
        ],
        { cwd: tmpDir },
      );
      const syncJson = JSON.parse(syncRes.stdout);
      expect(syncJson.schemaVersion).toBe(1);
      expect(syncJson.outPath).toBe('server/types/dgs/globals.d.ts');
    });

    it('handles Vite/Rolldown split tsconfig references cleanly without mixed-scope warnings', async () => {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'server'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          devDependencies: {
            vite: '^8.0.0',
            rolldown: '^1.0.0',
            '@types/google-apps-script': '^2.0.19',
          },
        }),
      );
      await fs.writeFile(
        path.join(tmpDir, '.clasp.json'),
        JSON.stringify({ scriptId: 'vite-rolldown', rootDir: 'dist' }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'server', 'appsscript.json'),
        JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'tsconfig.json'),
        JSON.stringify({
          files: [],
          references: [
            { path: './tsconfig.app.json' },
            { path: './tsconfig.gas.json' },
          ],
        }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'tsconfig.app.json'),
        JSON.stringify({
          compilerOptions: { lib: ['ES2023', 'DOM'] },
          include: ['src/**/*'],
        }),
      );
      await fs.writeFile(
        path.join(tmpDir, 'tsconfig.gas.json'),
        JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            types: ['google-apps-script'],
          },
          include: ['server/**/*'],
        }),
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'inspect'],
        { cwd: tmpDir },
      );
      const info = JSON.parse(stdout);
      expect(info.schemaVersion).toBe(1);
      expect(info.bundlers).toEqual(['vite', 'rolldown']);
      expect(info.appsscript.path).toBe('server/appsscript.json');
      expect(Object.keys(info.tsconfigs)).toEqual(
        expect.arrayContaining([
          'tsconfig.json',
          'tsconfig.app.json',
          'tsconfig.gas.json',
        ]),
      );
      expect(
        info.warnings.some((w: string) =>
          w.includes('mix GAS types with browser/frontend scope'),
        ),
      ).toBe(false);
    });

    it('reports killed=true on stderr with schemaVersion=1 when clasp versions times out', async () => {
      const claspPkgDir = path.join(tmpDir, 'node_modules', '@google', 'clasp');
      await fs.mkdir(claspPkgDir, { recursive: true });
      await fs.writeFile(
        path.join(claspPkgDir, 'package.json'),
        JSON.stringify({
          name: '@google/clasp',
          bin: { clasp: './cli.mjs' },
        }),
      );
      await fs.writeFile(
        path.join(claspPkgDir, 'cli.mjs'),
        `setTimeout(() => console.log('1 - late'), 5000);\n`,
      );

      let failedErr: {
        stdout?: string;
        stderr?: string;
        code?: number;
      } | null = null;
      try {
        await execFileAsync(
          process.execPath,
          [HELPER_PATH, 'versions', 'timeout_Lib-1', '--timeout', '150'],
          { cwd: tmpDir },
        );
      } catch (err) {
        failedErr = err as { stdout?: string; stderr?: string; code?: number };
      }

      expect(failedErr).not.toBeNull();
      expect(failedErr?.code).toBe(1);
      expect(failedErr?.stdout?.trim() ?? '').toBe('');
      const parsed = JSON.parse(failedErr?.stderr ?? '{}');
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.scriptId).toBe('timeout_Lib-1');
      expect(parsed.killed).toBe(true);
      expect(typeof parsed.error).toBe('string');
    });

    it('preserves leading //server/share prefix for Windows UNC paths in normalizeRelPath', async () => {
      const { normalizeRelPath } = (await import(
        pathToFileURL(HELPER_PATH).href
      )) as { normalizeRelPath: (relPath: string) => string };
      expect(normalizeRelPath('\\\\server\\share\\types\\globals.d.ts')).toBe(
        '//server/share/types/globals.d.ts',
      );
      expect(
        normalizeRelPath('\\\\server\\share\\sub\\..\\types\\globals.d.ts'),
      ).toBe('//server/share/types/globals.d.ts');
      expect(normalizeRelPath('D:\\types\\globals.d.ts')).toBe(
        'D:/types/globals.d.ts',
      );
      expect(normalizeRelPath('.\\server\\appsscript.json')).toBe(
        'server/appsscript.json',
      );
    });

    it('parses version lines with empty descriptions in clasp versions output', async () => {
      const claspPkgDir = path.join(tmpDir, 'node_modules', '@google', 'clasp');
      await fs.mkdir(claspPkgDir, { recursive: true });
      await fs.writeFile(
        path.join(claspPkgDir, 'package.json'),
        JSON.stringify({
          name: '@google/clasp',
          bin: { clasp: './cli.mjs' },
        }),
      );
      await fs.writeFile(
        path.join(claspPkgDir, 'cli.mjs'),
        `console.log('~ 3 Versions ~\\n1 - \\n2 -\\n3 - Stable release');\n`,
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [HELPER_PATH, 'versions', 'emptyDesc_Lib-1'],
        { cwd: tmpDir },
      );
      const parsed = JSON.parse(stdout);
      expect(parsed).toEqual({
        schemaVersion: 1,
        scriptId: 'emptyDesc_Lib-1',
        hasDeployedVersions: true,
        latest: { version: '3', description: 'Stable release' },
        versions: [
          { version: '1', description: '' },
          { version: '2', description: '' },
          { version: '3', description: 'Stable release' },
        ],
      });
    });

    it('handles --no-dev consistently on newly added library entries and leaves no temp files', async () => {
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      const typesDir = path.join(tmpDir, 'types', 'dgs');
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
      );
      await fs.mkdir(typesDir, { recursive: true });
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `declare namespace GoogleAppsScript {\n  namespace Libraries {\n    /** @scriptId lib_nodev_1 */\n    namespace OAuth2 {}\n  }\n}\n`,
      );

      const { stdout: upsertOut } = await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'upsert-manifest',
          '--appsscript',
          appsscriptPath,
          '--symbol',
          'OAuth2',
          '--id',
          'lib_nodev_1',
          '--version',
          '1',
          '--no-dev',
        ],
        { cwd: tmpDir },
      );
      const upsertResult = JSON.parse(upsertOut);
      expect(upsertResult.action).toBe('added');
      expect(upsertResult.entry).toEqual({
        userSymbol: 'OAuth2',
        version: '1',
        libraryId: 'lib_nodev_1',
      });
      expect('developmentMode' in upsertResult.entry).toBe(false);

      await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          appsscriptPath,
          '--types-dir',
          typesDir,
        ],
        { cwd: tmpDir },
      );

      const rootEntries = await fs.readdir(tmpDir);
      const typeEntries = await fs.readdir(typesDir);
      expect(rootEntries.filter((f) => f.endsWith('.tmp'))).toEqual([]);
      expect(typeEntries.filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('preserves symlinks and updates the symlink target atomically in upsert-manifest', async (ctx) => {
      const targetDir = path.join(tmpDir, 'shared');
      const linkDir = path.join(tmpDir, 'app');
      await fs.mkdir(targetDir, { recursive: true });
      await fs.mkdir(linkDir, { recursive: true });
      const realManifest = path.join(targetDir, 'appsscript.json');
      const linkedManifest = path.join(linkDir, 'appsscript.json');
      await fs.writeFile(
        realManifest,
        JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
      );
      if (process.platform !== 'win32') {
        await fs.chmod(realManifest, 0o600);
      }

      try {
        await fs.symlink(realManifest, linkedManifest, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip();
          return;
        }
        throw err;
      }

      await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'upsert-manifest',
          '--appsscript',
          linkedManifest,
          '--symbol',
          'OAuth2',
          '--id',
          'lib_symlink_1',
          '--version',
          '1',
        ],
        { cwd: tmpDir },
      );

      const linkStat = await fs.lstat(linkedManifest);
      expect(linkStat.isSymbolicLink()).toBe(true);
      const updated = JSON.parse(await fs.readFile(realManifest, 'utf-8'));
      expect(updated.dependencies.libraries).toEqual([
        {
          userSymbol: 'OAuth2',
          version: '1',
          libraryId: 'lib_symlink_1',
        },
      ]);
      if (process.platform !== 'win32') {
        const targetStat = await fs.stat(realManifest);
        expect(targetStat.mode & 0o777).toBe(0o600);
      }
    });

    it('writes to the target of a dangling symlink in sync-globals without replacing the symlink', async (ctx) => {
      const typesDir = path.join(tmpDir, 'types');
      await fs.mkdir(typesDir, { recursive: true });
      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({
          timeZone: 'Asia/Tokyo',
          runtimeVersion: 'V8',
          dependencies: {
            libraries: [
              { userSymbol: 'OAuth2', version: '1', libraryId: 'lib_dangle_1' },
            ],
          },
        }),
      );
      await fs.writeFile(
        path.join(typesDir, 'oauth2.d.ts'),
        `declare namespace GoogleAppsScript {\n  namespace Libraries {\n    /** @scriptId lib_dangle_1 */\n    namespace OAuth2 {}\n  }\n}\n`,
      );

      const linkedGlobals = path.join(typesDir, 'globals.d.ts');
      const targetGlobals = path.join(tmpDir, 'generated.d.ts');
      try {
        await fs.symlink('../generated.d.ts', linkedGlobals, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip();
          return;
        }
        throw err;
      }

      await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          appsscriptPath,
          '--types-dir',
          typesDir,
        ],
        { cwd: tmpDir },
      );

      const linkStat = await fs.lstat(linkedGlobals);
      expect(linkStat.isSymbolicLink()).toBe(true);
      const written = await fs.readFile(targetGlobals, 'utf-8');
      expect(written).toContain(
        'declare const OAuth2: typeof GoogleAppsScript.Libraries.OAuth2;',
      );
    });

    it('resolves dangling relative symlinks against the real parent directory when types-dir is a symlink', async (ctx) => {
      const sharedDir = path.join(tmpDir, 'shared');
      const sharedTypesDir = path.join(sharedDir, 'types');
      const projectDir = path.join(tmpDir, 'project');
      await fs.mkdir(sharedTypesDir, { recursive: true });
      await fs.mkdir(projectDir, { recursive: true });

      const appsscriptPath = path.join(projectDir, 'appsscript.json');
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({
          timeZone: 'Asia/Tokyo',
          runtimeVersion: 'V8',
          dependencies: {
            libraries: [
              {
                userSymbol: 'OAuth2',
                version: '1',
                libraryId: 'lib_dirlink_1',
              },
            ],
          },
        }),
      );
      await fs.writeFile(
        path.join(sharedTypesDir, 'oauth2.d.ts'),
        `declare namespace GoogleAppsScript {\n  namespace Libraries {\n    /** @scriptId lib_dirlink_1 */\n    namespace OAuth2 {}\n  }\n}\n`,
      );

      const unrelatedFile = path.join(projectDir, 'generated.d.ts');
      await fs.writeFile(unrelatedFile, '// unrelated file\n', 'utf-8');

      const linkedTypesDir = path.join(projectDir, 'types');
      const linkedGlobals = path.join(sharedTypesDir, 'globals.d.ts');
      const sharedTargetGlobals = path.join(sharedDir, 'generated.d.ts');
      try {
        await fs.symlink(sharedTypesDir, linkedTypesDir, 'dir');
        await fs.symlink('../generated.d.ts', linkedGlobals, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip();
          return;
        }
        throw err;
      }

      await execFileAsync(
        process.execPath,
        [
          HELPER_PATH,
          'sync-globals',
          '--appsscript',
          'appsscript.json',
          '--types-dir',
          'types',
        ],
        { cwd: projectDir },
      );

      const sharedWritten = await fs.readFile(sharedTargetGlobals, 'utf-8');
      expect(sharedWritten).toContain(
        'declare const OAuth2: typeof GoogleAppsScript.Libraries.OAuth2;',
      );
      expect(await fs.readFile(unrelatedFile, 'utf-8')).toBe(
        '// unrelated file\n',
      );
    });

    it('preserves 0660 permissions under umask 022 in upsert-manifest', async (ctx) => {
      if (process.platform === 'win32') {
        ctx.skip();
        return;
      }

      const appsscriptPath = path.join(tmpDir, 'appsscript.json');
      await fs.writeFile(
        appsscriptPath,
        JSON.stringify({ timeZone: 'Asia/Tokyo', runtimeVersion: 'V8' }),
      );
      await fs.chmod(appsscriptPath, 0o660);

      const prevUmask = process.umask(0o022);
      try {
        await execFileAsync(
          process.execPath,
          [
            HELPER_PATH,
            'upsert-manifest',
            '--appsscript',
            appsscriptPath,
            '--symbol',
            'OAuth2',
            '--id',
            'lib_mode_660',
            '--version',
            '1',
          ],
          { cwd: tmpDir },
        );
      } finally {
        process.umask(prevUmask);
      }

      const stat = await fs.stat(appsscriptPath);
      expect(stat.mode & 0o777).toBe(0o660);
    });
  });
});
