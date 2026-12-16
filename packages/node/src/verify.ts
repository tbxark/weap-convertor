import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateNativeOutput, renderReport } from '@weapp-convertor/compiler';
import type { CompilationManifest, GeneratedFile, MigrationReport } from '@weapp-convertor/core';
const run = promisify(execFile);
export interface VerifyOptions {
  strict?: boolean;
  install?: boolean;
  platform?: 'ios' | 'android';
}
export async function verifyProject(directory: string, options: VerifyOptions = {}) {
  const cwd = await fs.realpath(directory);
  const read = async (file: string) => {
    const target = path.resolve(cwd, file);
    if (!target.startsWith(cwd + path.sep)) throw new Error('Outside output directory: ' + file);
    if ((await fs.realpath(target)) !== target) throw new Error('Unexpected symlink: ' + file);
    return fs.readFile(target, 'utf8');
  };
  const report = JSON.parse(await read('migration/report.json')) as MigrationReport;
  const { checks } = report;
  const notes: string[] = [];
  const has = async (name: string) =>
    fs.stat(path.join(cwd, name)).then(
      () => true,
      () => false,
    );
  const pkg = (await has('package.json')) ? JSON.parse(await read('package.json')) : undefined;
  const manifest = JSON.parse(await read('migration/manifest.json')) as CompilationManifest;
  const files: GeneratedFile[] = [];
  const missingFiles: string[] = [];
  for (const { path: name, kind } of manifest.generatedFiles) {
    if (kind === 'report') continue;
    try {
      const content = kind === 'code' || name === 'package.json' ? await read(name) : '';
      if (!(await has(name))) missingFiles.push(name);
      else files.push({ path: name, kind, content });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      missingFiles.push(name);
    }
  }
  if (missingFiles.length) notes.push('Missing generated files: ' + missingFiles.join(', '));
  if (files.some((f) => f.kind === 'code')) {
    const issues = validateNativeOutput(files, report.dependencies);
    checks.syntax = issues.some((d) => d.feature === 'validate.syntax') ? 'FAIL' : 'PASS';
    checks.imports =
      missingFiles.length || issues.some((d) => d.feature === 'validate.imports') ? 'FAIL' : 'PASS';
    notes.push(...issues.map((issue) => issue.message));
  } else {
    checks.syntax = 'NOT RUN';
    checks.imports = missingFiles.length ? 'FAIL' : 'NOT RUN';
  }
  const manager =
    pkg?.packageManager?.split('@')[0] ??
    ((await has('pnpm-lock.yaml')) ? 'pnpm' : (await has('yarn.lock')) ? 'yarn' : 'npm');
  const required = ['syntax', 'imports', 'dependencies', 'typescript', 'bundle'];
  if (options.platform) required.push(options.platform);
  for (const key of ['dependencies', 'typescript', 'bundle', 'ios', 'android'])
    checks[key] = 'NOT RUN';
  async function check(key: string, command: string, args: string[]) {
    try {
      await run(command, args, {
        cwd,
        timeout: 600000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, CI: '1' },
      });
      checks[key] = 'PASS';
    } catch (e) {
      const err = e as Error & { stdout?: string; stderr?: string };
      checks[key] = 'FAIL';
      notes.push((key + ' ' + (err.stdout || err.stderr || err.message)).slice(-4000));
    }
  }
  if (options.install) {
    if (!pkg || !['pnpm', 'npm', 'yarn'].includes(manager))
      throw new Error('Expected package.json and a supported package manager');
    await check('install', manager, ['install']);
  } else delete checks.install;
  if (!pkg || !(await has('node_modules')))
    notes.push('Dependencies missing. Install the host project or run verify --install.');
  else {
    const missing: string[] = [];
    for (const name of Object.keys({ ...pkg.dependencies, ...report.dependencies })) {
      if (!(await has('node_modules/' + name + '/package.json'))) missing.push(name);
    }
    checks.dependencies = missing.length ? 'FAIL' : 'PASS';
    if (missing.length) notes.push('Missing packages: ' + missing.join(', '));
    const bin = (name: string) => path.join(cwd, 'node_modules/.bin', name);
    if ((await has('node_modules/.bin/tsc')) && (await has('tsconfig.json')))
      await check('typescript', bin('tsc'), ['--noEmit']);
    if (await has('node_modules/.bin/expo')) {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'weapp-bundle-'));
      try {
        const platform = options.platform ?? 'android';
        await check('bundle', bin('expo'), ['export', '--platform', platform, '--output-dir', tmp]);
        if (options.platform) {
          if (!(await has(platform))) notes.push('Native project missing: ' + platform);
          else if (platform === 'ios')
            await check('ios', bin('expo'), [
              'run:ios',
              '--device',
              'generic',
              '--no-bundler',
              '--no-install',
              '--output',
              path.join(tmp, 'ios'),
            ]);
          else {
            const wrapper = path.join(
              cwd,
              'android',
              process.platform === 'win32' ? 'gradlew.bat' : 'gradlew',
            );
            if (await has(path.relative(cwd, wrapper)))
              await check('android', wrapper, ['-p', 'android', ':app:assembleDebug']);
            else notes.push('Missing Android Gradle wrapper.');
          }
        }
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    } else notes.push('Local Expo CLI missing');
  }
  const ok =
    !Object.values(checks).includes('FAIL') &&
    (!options.strict ||
      (required.every((k) => checks[k] === 'PASS') && !report.tasks.some((t) => t.blocking)));
  const tmp = await fs.mkdtemp(path.join(cwd, 'migration', '.verify-'));
  try {
    for (const [name, body] of [
      ['report.json', JSON.stringify(report, null, 2) + '\n'],
      ['report.md', renderReport(report)],
    ] as const) {
      await fs.writeFile(path.join(tmp, name), body);
      await fs.rename(path.join(tmp, name), path.join(cwd, 'migration', name));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  return { ok, checks, notes };
}
