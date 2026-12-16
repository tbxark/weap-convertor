import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();
const PKG_DIR = path.join(ROOT, 'dist/weapp-convertor');
const MP_EXAMPLE = path.join(ROOT, 'examples/miniprogram');

async function main() {
  const pkgJson = JSON.parse(await fs.readFile(path.join(PKG_DIR, 'package.json'), 'utf8'));
  assert.equal(pkgJson.name, 'weapp-convertor');
  assert.equal(
    pkgJson.version,
    JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version,
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'weapp-tarball-smoke-'));
  const packDir = path.join(tmpRoot, 'pack');
  const installDir = path.join(tmpRoot, 'clean-room');
  const compiledOut = path.join(tmpRoot, 'compiled-rn');
  const nativeSrc = path.join(tmpRoot, 'native-src');
  const nativeOut = path.join(tmpRoot, 'native-out');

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

    const installedPkgDir = path.join(installDir, 'node_modules/weapp-convertor');
    await fs.writeFile(path.join(installDir, 'package.json'), '{"type":"module","private":true}');
    await execFileAsync(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', tgzPath],
      { cwd: installDir, timeout: 120000 },
    );
    await fs.stat(path.join(installedPkgDir, 'docs/review.md'));
    const binJs = path.join(installedPkgDir, 'bin.js');

    // 1. --version check
    const { stdout: verOut } = await execFileAsync(process.execPath, [binJs, '--version'], {
      cwd: installDir,
    });
    assert.equal(verOut.trim(), pkgJson.version);
    await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import { compile } from 'weapp-convertor';",
          "const result = await compile({componentName:'Card',filename:'card.wxml',wxml:'<view/>'});",
          "if (result.status !== 'success' || !result.files.length) throw new Error(JSON.stringify(result.diagnostics));",
        ].join('\n'),
      ],
      { cwd: installDir },
    );

    await fs.writeFile(
      path.join(installDir, 'consumer.ts'),
      [
        "import {compile,convertUnit} from 'weapp-convertor';",
        "import {verifyProject} from 'weapp-convertor/node';",
        "import {compileZip} from 'weapp-convertor/browser';",
        "import {definePlugin} from 'weapp-convertor/plugin';",
        "import {reactNativeTarget} from 'weapp-convertor/react-native';",
        "definePlugin({name:'demo',apiVersion:2,setup(api){api.registerTarget(reactNativeTarget)}});",
        "import {convertPath,initWorkspace,Workspace} from 'weapp-convertor/node';",
        'void [compile,convertUnit,convertPath,initWorkspace,Workspace,verifyProject,compileZip];',
      ].join('\n'),
    );
    await execFileAsync(
      path.join(ROOT, 'node_modules/.bin/tsc'),
      [
        '--ignoreConfig',
        '--strict',
        '--noEmit',
        '--module',
        'nodenext',
        '--target',
        'ES2023',
        'consumer.ts',
      ],
      { cwd: installDir },
    ).catch((e) => {
      throw new Error(e.stdout || e.message);
    });
    await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "for(const sub of ['node','browser','plugin','react-native'])await import('weapp-convertor/'+sub)",
      ],
      { cwd: installDir },
    );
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

    // 4. A single page converts into its own candidate without the rest of the project.
    const pageOut = path.join(tmpRoot, 'home-candidate');
    const { stdout: convertOut } = await execFileAsync(
      process.execPath,
      [
        binJs,
        'convert',
        'page',
        'pages/home/index',
        '--root',
        MP_EXAMPLE,
        '-o',
        pageOut,
        '--format',
        'json',
      ],
      { cwd: installDir },
    );
    const convertJson = JSON.parse(convertOut);
    assert.equal(convertJson.schemaVersion, 1);
    assert.equal(convertJson.status, 'success');
    assert.equal(convertJson.unit.id, 'page:pages/home/index');
    await fs.stat(path.join(pageOut, 'src/generated/screens/PagesHomeIndex/index.tsx'));
    await assert.rejects(fs.stat(path.join(pageOut, 'src/generated/screens/PagesDetailIndex')));

    // 5. A workspace stores candidates beside a new Expo host without writing host sources.
    const hostDir = path.join(tmpRoot, 'host');
    const cli = async (...args) =>
      JSON.parse(
        (
          await execFileAsync(process.execPath, [binJs, ...args, '--format', 'json'], {
            cwd: installDir,
          })
        ).stdout,
      );
    assert.equal((await cli('init', MP_EXAMPLE, '-o', hostDir, '--host', 'expo')).created, true);
    await fs.stat(path.join(hostDir, 'App.tsx'));
    const wsConvert = await cli('convert', 'page', 'pages/home/index', '--workspace', hostDir);
    assert.match(wsConvert.candidate.id, /^c[0-9a-f]{16}$/);
    await fs.stat(path.join(hostDir, 'src/navigation/screens.tsx'));
    await assert.rejects(fs.stat(path.join(hostDir, 'src/generated')));
    const wsStatus = await cli('status', '--workspace', hostDir);
    assert.equal(wsStatus.units[0].progress, 'generated');

    // 6. Only the required native provider should be included.
    await fs.mkdir(path.join(nativeSrc, 'pages/index'), { recursive: true });
    await fs.writeFile(
      path.join(nativeSrc, 'app.json'),
      JSON.stringify({ pages: ['pages/index/index'] }),
    );
    await fs.writeFile(
      path.join(nativeSrc, 'pages/index/index.wxml'),
      `<view><slider value="{{v}}" bindchange="onSlide" /></view>`,
    );
    await fs.writeFile(
      path.join(nativeSrc, 'pages/index/index.js'),
      `Page({ data: { v: 10 }, onSlide(e) { this.setData({ v: e.detail.value }); } });`,
    );
    const { stdout: nativeJsonOut } = await execFileAsync(
      process.execPath,
      [binJs, 'compile', nativeSrc, '--migration', 'project', '-o', nativeOut, '--format', 'json'],
      { cwd: installDir },
    );
    const nativeResult = JSON.parse(nativeJsonOut);
    assert.equal(nativeResult.status, 'success');
    assert.equal(nativeResult.manifest.dependencies['@react-native-community/slider'], '5.2.1');

    assert.equal(nativeResult.manifest.dependencies['@react-native-picker/picker'], undefined);

    console.log(
      `Tarball smoke test passed (${tgzName}): --version, API import, inspect, compile, convert, workspace and native providers verified in isolated clean-room.`,
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

await main();
