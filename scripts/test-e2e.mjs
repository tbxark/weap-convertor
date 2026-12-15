import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const CLI_BIN = path.join(ROOT, 'apps/cli/dist/bin.js');
const MP_EXAMPLE = path.join(ROOT, 'examples/miniprogram');
const RN_OUT = path.join(ROOT, 'examples/react-native/generated-smoke');
const SPEC_SRC = path.join(ROOT, 'examples/react-native/spec-mp-tmp');
const SPEC_OUT = path.join(ROOT, 'examples/react-native/generated-smoke-spec');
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
  const vitePkg = require.resolve(
    path.join(ROOT, 'apps/playground/node_modules/vite/package.json'),
  );
  const rolldownPath = createRequire(vitePkg).resolve('rolldown');
  const { rolldown } = await import(rolldownPath);

  const assetStubPlugin = {
    name: 'rn-asset-stub',
    load(id) {
      if (/\.(png|jpe?g|gif|webp|svg)$/i.test(id)) {
        return 'export default 1;';
      }
      return null;
    },
  };

  const bundle = await rolldown({
    input: path.join(outDir, 'App.tsx'),
    external: (id) =>
      id === 'react' ||
      id.startsWith('react/') ||
      id === 'react-native' ||
      id.startsWith('@react-navigation/') ||
      id === 'react-native-safe-area-context' ||
      id === 'react-native-screens',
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
    await verifyBundleImports(outDir);
    await verifyHeadlessBundle(outDir);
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
    `<view class="box custom-class"><text>{{name}}: {{value}} ({{count}})</text></view>`,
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
    <view hidden={{ isHidden }} let:label="{{ user.profile.name }}" class:active="{{ isActive }}" style:background-color="#fff">
      <field-box custom-class="ext-cls" count="{{count}}" />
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
    `.active { border-width: 2rpx; } .ext-cls { margin-top: 8rpx; }`,
  );
  await fs.writeFile(
    path.join(SPEC_SRC, 'pages/home/index.js'),
    `Component({
      data: {
        isHidden: false,
        isActive: true,
        count: 1,
        draft: '',
        richNodes: [{ name: 'p', children: [{ type: 'text', text: 'OK' }] }],
        user: { profile: { name: 'Ada' } }
      },
      methods: {
        onLoad() {},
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
} finally {
  await fs.rm(SPEC_SRC, { recursive: true, force: true });
}

console.log('E2E passed: compiled projects generated and passed strict RN TypeScript typecheck.');
