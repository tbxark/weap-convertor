import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();
const CLI_BIN = path.join(ROOT, 'apps/cli/dist/bin.js');
const MP_EXAMPLE = path.join(ROOT, 'examples/miniprogram');
const RN_OUT = path.join(ROOT, 'examples/react-native/generated-smoke');
const SPEC_SRC = path.join(ROOT, 'examples/react-native/spec-mp-tmp');
const SPEC_OUT = path.join(ROOT, 'examples/react-native/generated-smoke-spec');
const TSC_BIN = path.join(ROOT, 'examples/react-native/node_modules/.bin/tsc');

async function runRnTypecheckCompile(sourceDir, outDir) {
  await fs.rm(outDir, { recursive: true, force: true });
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      CLI_BIN,
      'compile',
      sourceDir,
      '--migration',
      'project',
      '--profile',
      'expo',
      '-o',
      outDir,
      '--format',
      'json',
    ],
    { cwd: ROOT },
  );

  const summary = JSON.parse(stdout);
  if (summary.status !== 'success') {
    console.error(`E2E compile failed for ${sourceDir}:`, summary);
    process.exit(1);
  }

  // Symlink examples/react-native/node_modules so real tsc typechecks against RN + React 19 + React Navigation 7
  await fs.symlink(
    path.join(ROOT, 'examples/react-native/node_modules'),
    path.join(outDir, 'node_modules'),
    'dir',
  );

  try {
    await execFileAsync(TSC_BIN, ['--noEmit', '-p', path.join(outDir, 'tsconfig.json')], {
      cwd: outDir,
    });
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
}

await runRnTypecheckCompile(MP_EXAMPLE, RN_OUT);

// Second E2E fixture exercising WXML/Config/Component/WXS spec features under strict RN TypeScript
await fs.rm(SPEC_SRC, { recursive: true, force: true });
try {
  await fs.mkdir(path.join(SPEC_SRC, 'pages/home'), { recursive: true });
  await fs.mkdir(path.join(SPEC_SRC, 'components/field'), { recursive: true });
  await fs.mkdir(path.join(SPEC_SRC, 'utils'), { recursive: true });

  await fs.writeFile(
    path.join(SPEC_SRC, 'app.json'),
    JSON.stringify({
      pages: ['pages/home/index'],
      entryPagePath: 'pages/home/index',
      resolveAlias: { '@utils/*': 'utils/*', '~/*': '/*' },
      window: { navigationStyle: 'custom' },
      usingComponents: { 'field-box': '~/components/field/index' },
    }),
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'utils/shared.wxs'),
    `function fmt(v) { return v + 1; } module.exports = { fmt: fmt };`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.json'),
    JSON.stringify({ component: true }),
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.wxml'),
    `<view class="box custom-class"><text>{{name}}: {{value}}</text></view>`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.wxss'),
    `.box { padding: 10rpx; }`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.js'),
    `Component({
      behaviors: ['wx://form-field'],
      externalClasses: ['custom-class'],
      options: { pureDataPattern: /^_/ },
      data: { _internal: 1 }
    });`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.json'),
    JSON.stringify({
      usingComponents: { 'van-btn': '@vant/weapp/button/index' },
    }),
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.wxml'),
    `<wxs module="m">var s = require('@utils/shared.wxs'); module.exports = { fmt: s.fmt };</wxs>
    <view hidden={{ isHidden }} let:label="{{ user.profile.name }}" class:active="{{ isActive }}" style:background-color="#fff">
      <field-box custom-class="ext-cls" />
      <van-btn type="primary" bindtap="inc">Go</van-btn>
      <text>{{label}} - {{m.fmt(count)}}</text>
    </view>`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.wxss'),
    `.active { border-width: 2rpx; } .ext-cls { margin-top: 8rpx; }`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.js'),
    `Component({
      data: { isHidden: false, isActive: true, count: 1, user: { profile: { name: 'Ada' } } },
      methods: {
        onLoad() {},
        onPullDownRefresh() {},
        inc() { this.setData({ count: this.data.count + 1 }); }
      }
    });`,
  );

  await runRnTypecheckCompile(SPEC_SRC, SPEC_OUT);
} finally {
  await fs.rm(SPEC_SRC, { recursive: true, force: true });
}

console.log('E2E passed: compiled projects generated and passed strict RN TypeScript typecheck.');
