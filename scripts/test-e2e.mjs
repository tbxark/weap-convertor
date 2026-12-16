import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { rolldown } from 'rolldown';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { runHostIntegration } from './e2e-hosts.mjs';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();
const CLI_BIN = path.join(ROOT, 'apps/cli/dist/bin.js');
const MP_EXAMPLE = path.join(ROOT, 'examples/miniprogram');
const TEMP = await fs.mkdtemp(path.join(os.tmpdir(), 'weapp-e2e-'));
const RN_OUT = path.join(TEMP, 'generated-smoke');
const SPEC_SRC = path.join(TEMP, 'spec-mp');
const SPEC_OUT = path.join(TEMP, 'generated-smoke-spec');
const TSC_BIN = path.join(ROOT, 'examples/react-native/node_modules/.bin/tsc');

async function walkFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
}

async function verifyBundleImports(outDir) {
  const pkgJson = JSON.parse(await fs.readFile(path.join(outDir, 'package.json'), 'utf8'));
  const declaredDeps = new Set(Object.keys(pkgJson.dependencies ?? {}));
  const allFiles = await walkFiles(outDir);
  const fileSet = new Set(allFiles);

  for (const file of allFiles) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const content = await fs.readFile(file, 'utf8');
    const dir = path.dirname(file);

    const specMatches = [
      ...content.matchAll(
        /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      ),
      ...content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g),
    ];

    for (const m of specMatches) {
      const spec = m[1];
      if (!spec) continue;
      if (spec.startsWith('.')) {
        const base = path.resolve(dir, spec);
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.js`,
          path.join(base, 'index.ts'),
          path.join(base, 'index.tsx'),
        ];
        if (!candidates.some((c) => fileSet.has(c))) {
          throw new Error(
            `Unresolved relative import/asset "${spec}" in "${path.relative(outDir, file)}"`,
          );
        }
      } else {
        const pkgName = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        if (!declaredDeps.has(pkgName)) {
          throw new Error(
            `Undeclared package import "${spec}" in "${path.relative(outDir, file)}"`,
          );
        }
      }
    }
  }
}

async function verifyHeadlessBundle(outDir) {
  const assetStubPlugin = {
    name: 'rn-asset-stub',
    load(id) {
      if (/\.(png|jpe?g|gif|webp|svg)$/i.test(id)) {
        return 'export default 1;';
      }
      return null;
    },
  };

  const pkg = JSON.parse(await fs.readFile(path.join(outDir, 'package.json'), 'utf8'));
  const bundle = await rolldown({
    input: path.join(outDir, pkg.main),
    external: (id) =>
      Object.keys(pkg.dependencies).some((dep) => id === dep || id.startsWith(dep + '/')),
    plugins: [assetStubPlugin],
  });
  try {
    const out = await bundle.generate({ format: 'esm' });
    if (!out.output[0]?.code) {
      throw new Error(`Empty bundle output for ${outDir}`);
    }
  } finally {
    await bundle.close();
  }
}

async function runRnTypecheckCompile(sourceDir, outDir, extraArgs = []) {
  await fs.rm(outDir, { recursive: true, force: true });
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      CLI_BIN,
      'compile',
      sourceDir,
      '--migration',
      'project',
      '-o',
      outDir,
      '--format',
      'json',
      ...extraArgs,
    ],
    { cwd: ROOT },
  ).catch((err) => {
    if (err.code === 1 && sourceDir === SPEC_SRC && err.stdout) return err;
    throw err;
  });

  const summary = JSON.parse(stdout);
  if (
    sourceDir === SPEC_SRC
      ? summary.status !== 'partial' ||
        summary.diagnostics
          .filter((d) => d.blocking)
          .map((d) => d.feature)
          .join() !== 'config.externalComponent'
      : summary.status !== 'success'
  ) {
    console.error(`E2E compile failed for ${sourceDir}:`, summary);
    throw new Error('Unexpected compilation status: ' + summary.status);
  }

  if (sourceDir === SPEC_SRC) {
    const { dependencies } = JSON.parse(
      await fs.readFile(path.join(outDir, 'package.json'), 'utf8'),
    );
    for (const dep of [
      'expo-sqlite',
      'expo-clipboard',
      'expo-image-picker',
      'expo-location',
      'expo-file-system',
      'react-native-gesture-handler',
      'react-native-reanimated',
      'react-native-worklets',
    ]) {
      if (!dependencies[dep]) throw new Error('Missing ' + dep);
    }
  }
  // Symlink examples/react-native/node_modules so real tsc typechecks against RN + React 19 + React Navigation 7
  await fs.symlink(
    path.join(ROOT, 'examples/react-native/node_modules'),
    path.join(outDir, 'node_modules'),
    'dir',
  );

  try {
    await verifyBundleImports(outDir);
    await verifyHeadlessBundle(outDir);
    await execFileAsync(TSC_BIN, ['--noEmit', '-p', path.join(outDir, 'tsconfig.json')], {
      cwd: outDir,
    });
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
}

// A page candidate converted with its local dependencies must typecheck on its own.
async function runCandidateTypecheck(root, page, outDir, expected = 'success') {
  // A partial conversion exits with 1 but still writes the candidate.
  const { stdout } = await execFileAsync(
    process.execPath,
    [CLI_BIN, 'convert', 'page', page, '--root', root, '--deps', 'include', '-o', outDir],
    { cwd: ROOT },
  ).catch((error) => (error.code === 1 ? error : Promise.reject(error)));
  if (
    !stdout.includes('Status: ' + expected) ||
    /validate\.imports|Unresolved generated import/.test(stdout)
  )
    throw new Error('Candidate conversion failed:\n' + stdout);
  await fs.writeFile(
    path.join(outDir, 'tsconfig.json'),
    JSON.stringify({ extends: 'expo/tsconfig.base', compilerOptions: { strict: true } }),
  );
  await fs.symlink(
    path.join(ROOT, 'examples/react-native/node_modules'),
    path.join(outDir, 'node_modules'),
    'dir',
  );
  try {
    await execFileAsync(TSC_BIN, ['--noEmit', '-p', path.join(outDir, 'tsconfig.json')], {
      cwd: outDir,
    });
  } catch (error) {
    throw new Error(
      'Candidate typecheck failed for ' + page + ':\n' + (error.stdout || error.message),
      { cause: error },
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
}

try {
  await runHostIntegration({ ROOT, CLI_BIN, TSC_BIN, MP_EXAMPLE, TEMP });
  await runRnTypecheckCompile(MP_EXAMPLE, RN_OUT);
  // Native and compat units share one navigator: native pages dispatch to the same route names.
  await runRnTypecheckCompile(MP_EXAMPLE, path.join(TEMP, 'generated-native'), [
    '--strategy',
    'native',
  ]);
  await runCandidateTypecheck(MP_EXAMPLE, 'pages/home/index', path.join(TEMP, 'home-candidate'));

  // Second E2E fixture exercising WXML/Config/Component/WXS spec features under strict RN TypeScript

  await fs.mkdir(path.join(SPEC_SRC, 'pages/home'), { recursive: true });
  await fs.writeFile(
    path.join(SPEC_SRC, 'stack.wxml'),
    '<view style="padding:20rpx;"><navigator url="/pages/home/index">Go</navigator><input disabled="false" maxlength="4"/></view>',
  );
  await fs.mkdir(path.join(SPEC_SRC, 'components/field'), { recursive: true });
  await fs.mkdir(path.join(SPEC_SRC, 'utils'), { recursive: true });
  await fs.writeFile(
    path.join(SPEC_SRC, 'app.js'),
    "import {inc} from './utils/price'; App({globalData:{count:0},onLaunch(){this.globalData.count=inc(1)},onShow(){},onHide(){},getCount(){return this.globalData.count}})",
  );
  await fs.writeFile(path.join(SPEC_SRC, 'utils/tax.js'), 'module.exports = {value:1}');
  await fs.writeFile(path.join(SPEC_SRC, 'utils/price.js'), 'export function inc(n){return n+1}');

  await fs.writeFile(
    path.join(SPEC_SRC, 'app.json'),
    JSON.stringify({
      pages: ['pages/home/index', 'stack'],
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
    `<view class="box custom-class"><slot name="header"/><slot/><text>{{name}}: {{value}} ({{count}})</text></view>`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.wxss'),
    `:host { margin-bottom: 12rpx; } .box { padding: 10rpx; }`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'components/field/index.js'),
    `Component({
      behaviors: ['wx://form-field'],
      externalClasses: ['custom-class'],
      options: { pureDataPattern: /^_/ },
      properties: {
        count: {
          type: Number,
          value: 0,
          observer(nextVal) {
            this.setData({ _lastCount: nextVal });
          }
        }
      },
      data: { _internal: 1, _lastCount: 0 }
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
    <view animation="{{motion}}"/>\n    <view worklet:touchmove="drag" style="transform:translate({{x}}px,{{y}}px)"/>
    <view class="panel {{isActive?'on':''}}"/>
    <template name="row"><text>{{title}}</text></template>
    <template name="other"><text>{{title}}</text></template>
    <template is="{{ isActive ? 'row' : 'other' }}" data="{{ title: draft }}"/>
    <view hidden={{ isHidden }} let:label="{{ user.profile.name }}" class:active="{{ isActive }}" style:background-color="#fff">
      <field-box custom-class="ext-cls" count="{{count}}"><text slot="header">Header</text><text>Content</text></field-box>
      <van-btn type="primary" bindtap="inc">Go</van-btn>
      <input model:value="{{ draft }}" placeholder="Type" />
      <progress percent="{{ count * 10 }}" show-info="true" />
      <checkbox-group bindchange="onChecks"><checkbox value="a" checked="true">A</checkbox></checkbox-group>
      <radio-group bindchange="onRadio"><radio value="r1" checked>R1</radio></radio-group>
      <rich-text nodes="{{ richNodes }}" />
      <view wx:for="{{ 2 }}" wx:key="*this"><text>Item {{item}}</text></view>
      <text>{{label}} - {{m.fmt(count)}}</text>
    </view>`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.wxss'),
    `@keyframes pulse{from{opacity:0}to{opacity:1}}
    .panel{--gap:10px;display:flex;gap:var(--gap);width:calc(90vw - 12rpx);height:20vh;animation:pulse 1s linear infinite;transition:opacity 200ms ease}
    .panel.on{opacity:0.5}
    @media (min-width:600px){.panel{padding:8px}}
    .active { border-width: 2rpx; } .ext-cls { margin-top: 8rpx; }`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.js'),
    `import {inc} from '../../utils/price'; function nextValue(n){return inc(n+1)} Component({
      data: {
        motion:{}, x:0,y:0,isHidden: false,
        isActive: true,
        count: 1,
        draft: '',
        richNodes: [{ name: 'p', children: [{ type: 'text', text: 'OK' }] }],
        user: { profile: { name: 'Ada' } }
      },
      methods: {
        play(){const a=wx.createAnimation({duration:320});a.opacity(1).translateY(8).step().rotate(45).step();this.setData({motion:a.export()});},\n        drag(e){'worklet';this.setData({x:e.touches[0].clientX,y:e.touches[0].clientY});},
        locate(){
          wx.setStorageSync('draft',1);wx.getStorage({key:'draft'});
          wx.getLocation({});
          wx.chooseImage({});
          wx.setClipboardData({data:'test'});
          wx.getFileSystemManager();
          const dir=wx.env.USER_DATA_PATH;
        },
        async onLoad() { await Promise.resolve(); this.setData({count:nextValue(getApp().getCount())+require("../../utils/tax").value}); },
        onShow(){},onHide(){},onReady(){},
        onPullDownRefresh() {},
        onChecks() {},
        onRadio() {},
        inc() {
          this.setData({ count: this.data.count + 1 });
          wx.uploadFile({ url: 'https://example.com/up', filePath: '/tmp/a.txt', name: 'file' });
        }
      }
    });`,
  );

  await runRnTypecheckCompile(SPEC_SRC, SPEC_OUT);
  await runCandidateTypecheck(
    SPEC_SRC,
    'pages/home/index',
    path.join(TEMP, 'spec-candidate'),
    'partial',
  );
} finally {
  await fs.rm(TEMP, { recursive: true, force: true });
}

console.log(
  'E2E passed: compiled projects, page candidates and Expo/existing host integrations passed strict RN TypeScript typecheck.',
);
