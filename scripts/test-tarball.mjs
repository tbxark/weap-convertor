import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();
const PKG_DIR = path.join(ROOT, 'dist/weapp-convertor');
const MP_EXAMPLE = path.join(ROOT, 'examples/miniprogram');

async function resolveExternalPackageDir(pkgName) {
  const candidates = [
    path.join(ROOT, 'apps/cli/node_modules', pkgName),
    path.join(ROOT, 'packages/compiler/node_modules', pkgName),
    path.join(ROOT, 'packages/compiler-style/node_modules', pkgName),
    path.join(ROOT, 'packages/compiler-template/node_modules', pkgName),
    path.join(ROOT, 'packages/node/node_modules', pkgName),
    path.join(ROOT, 'packages/target-react-native/node_modules', pkgName),
    path.join(ROOT, 'node_modules', pkgName),
  ];
  for (const c of candidates) {
    try {
      await fs.stat(c);
      return await fs.realpath(c);
    } catch {
      // continue
    }
  }
  // Fallback: scan node_modules/.pnpm store for matching package folder
  const pnpmDir = path.join(ROOT, 'node_modules/.pnpm');
  const entries = await fs.readdir(pnpmDir);
  const encoded = pkgName.replace('/', '+') + '@';
  const match = entries.find((e) => e.startsWith(encoded));
  if (match) {
    const candidate = path.join(pnpmDir, match, 'node_modules', pkgName);
    await fs.stat(candidate);
    return await fs.realpath(candidate);
  }
  throw new Error(`Could not locate installed external dependency "${pkgName}"`);
}

async function main() {
  const pkgJson = JSON.parse(await fs.readFile(path.join(PKG_DIR, 'package.json'), 'utf8'));
  assert.equal(pkgJson.name, 'weapp-convertor');
  assert.equal(pkgJson.version, '0.0.1');

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'weapp-tarball-smoke-'));
  const packDir = path.join(tmpRoot, 'pack');
  const installDir = path.join(tmpRoot, 'clean-room');
  const compiledOut = path.join(tmpRoot, 'compiled-rn');
  const tier1Src = path.join(tmpRoot, 'tier1-src');
  const tier1Out = path.join(tmpRoot, 'tier1-out');

  try {
    await fs.mkdir(packDir, { recursive: true });
    await fs.mkdir(installDir, { recursive: true });

    const { stdout: packOut } = await execFileAsync(
      'npm',
      ['pack', PKG_DIR, '--pack-destination', packDir],
      { cwd: packDir },
    );
    const tgzName = packOut.trim().split('\n').pop()?.trim();
    if (!tgzName || !tgzName.endsWith('.tgz')) {
      throw new Error(`Unexpected npm pack output: ${packOut}`);
    }
    const tgzPath = path.join(packDir, tgzName);

    // Extract tarball into clean-room/node_modules/weapp-convertor (no workspace packages present)
    const installedPkgDir = path.join(installDir, 'node_modules/weapp-convertor');
    await fs.mkdir(installedPkgDir, { recursive: true });
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', installedPkgDir, '--strip-components=1']);

    // Populate ONLY declared external runtime dependencies (plus .pnpm store for transitive resolution)
    const nmDir = path.join(installDir, 'node_modules');
    await fs.symlink(path.join(ROOT, 'node_modules/.pnpm'), path.join(nmDir, '.pnpm'), 'dir');
    for (const depName of Object.keys(pkgJson.dependencies)) {
      const target = await resolveExternalPackageDir(depName);
      const linkPath = path.join(nmDir, depName);
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.symlink(target, linkPath, 'dir');
    }

    const binJs = path.join(installedPkgDir, 'bin.js');

    // 1. --version check
    const { stdout: verOut } = await execFileAsync(process.execPath, [binJs, '--version'], {
      cwd: installDir,
    });
    assert.equal(verOut.trim(), '0.0.1');

    // 2. inspect check
    const { stdout: inspectOut } = await execFileAsync(
      process.execPath,
      [binJs, 'inspect', MP_EXAMPLE, '--migration', 'project', '--format', 'json'],
      { cwd: installDir },
    );
    const inspectJson = JSON.parse(inspectOut);
    assert.equal(inspectJson.status, 'success');
    assert.equal(inspectJson.hasBlockers, false);

    // 3. compile check
    const { stdout: compileOut } = await execFileAsync(
      process.execPath,
      [
        binJs,
        'compile',
        MP_EXAMPLE,
        '--migration',
        'project',
        '--profile',
        'expo',
        '-o',
        compiledOut,
        '--format',
        'json',
      ],
      { cwd: installDir },
    );
    const compileJson = JSON.parse(compileOut);
    assert.equal(compileJson.status, 'success');
    await fs.stat(path.join(compiledOut, 'App.tsx'));
    await fs.stat(path.join(compiledOut, 'migration/manifest.json'));

    // 4. --tier1 flag check
    await fs.mkdir(path.join(tier1Src, 'pages/index'), { recursive: true });
    await fs.writeFile(
      path.join(tier1Src, 'app.json'),
      JSON.stringify({ pages: ['pages/index/index'] }),
    );
    await fs.writeFile(
      path.join(tier1Src, 'pages/index/index.wxml'),
      `<view><slider value="{{v}}" bindchange="onSlide" /></view>`,
    );
    await fs.writeFile(
      path.join(tier1Src, 'pages/index/index.js'),
      `Page({ data: { v: 10 }, onSlide(e) { this.setData({ v: e.detail.value }); } });`,
    );
    const { stdout: tier1JsonOut } = await execFileAsync(
      process.execPath,
      [
        binJs,
        'compile',
        tier1Src,
        '--migration',
        'project',
        '--profile',
        'expo',
        '--tier1',
        '-o',
        tier1Out,
        '--format',
        'json',
      ],
      { cwd: installDir },
    );
    const tier1Result = JSON.parse(tier1JsonOut);
    assert.equal(tier1Result.status, 'success');
    assert.equal(tier1Result.manifest.dependencies['@react-native-community/slider'], '^4.5.0');

    // 5. serve smoke check
    const port = 4399;
    const srv = spawn(process.execPath, [binJs, 'serve', '--port', String(port)], {
      cwd: installDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('serve startup timeout')), 5000);
        srv.stderr.on('data', (chunk) => {
          if (String(chunk).includes('listening')) {
            clearTimeout(timeout);
            resolve();
          }
        });
        srv.on('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`serve exited prematurely with ${code}`));
        });
      });
      const { status, body } = await new Promise((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/api/health`, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              raw += chunk;
            });
            res.on('end', () => {
              try {
                resolve({ status: res.statusCode, body: JSON.parse(raw) });
              } catch (err) {
                reject(err);
              }
            });
          })
          .on('error', reject);
      });
      assert.equal(status, 200);
      assert.equal(body.ok, true);
    } finally {
      srv.kill('SIGTERM');
    }

    console.log(
      `Tarball smoke test passed (${tgzName}): --version, inspect, compile, --tier1, and serve verified in isolated clean-room.`,
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

await main();
