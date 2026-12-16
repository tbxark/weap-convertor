// Integrates the same MiniProgram page into a blank Expo shell and into an existing React Native
// app through the migration workspace, the way an agent would, and type-checks both hosts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sha256 = (content) => createHash('sha256').update(content).digest('hex');

export async function runHostIntegration({ ROOT, CLI_BIN, TSC_BIN, MP_EXAMPLE, TEMP }) {
  const nodeModules = path.join(ROOT, 'examples/react-native/node_modules');
  const source = path.join(TEMP, 'hosts-mini');
  await fs.cp(MP_EXAMPLE, source, { recursive: true });

  const cli = async (...args) => {
    const run = await execFileAsync(process.execPath, [CLI_BIN, ...args, '--format', 'json'], {
      cwd: ROOT,
    }).catch((error) => (error.code === 1 ? error : Promise.reject(error)));
    return JSON.parse(run.stdout);
  };
  const typecheck = async (host, label) => {
    try {
      await execFileAsync(TSC_BIN, ['--noEmit', '-p', path.join(host, 'tsconfig.json')], {
        cwd: host,
      });
    } catch (error) {
      throw new Error(`${label} typecheck failed:\n${error.stdout || error.message}`, {
        cause: error,
      });
    }
  };
  const write = async (host, rel, content) => {
    await fs.mkdir(path.dirname(path.join(host, rel)), { recursive: true });
    await fs.writeFile(path.join(host, rel), content);
  };
  const edit = async (host, rel, update) =>
    write(host, rel, update(await fs.readFile(path.join(host, rel), 'utf8')));
  const contentOf = (artifact) =>
    artifact.encoding === 'base64' ? Buffer.from(artifact.content, 'base64') : artifact.content;

  /** Writes accepted mappings and checks with the hashes the checks ran against, then accepts. */
  const accept = async (host, candidate, targetsOf) => {
    const files = candidate.files.map((f) => {
      const targets = targetsOf(f.path);
      return targets
        ? { generated: f.path, targets }
        : { generated: f.path, disposition: 'omitted', reason: 'Not used by this host' };
    });
    const targetHashes = {};
    for (const f of files)
      for (const target of f.targets ?? [])
        targetHashes[target] = sha256(await fs.readFile(path.join(host, target)));
    const mapping = path.join(TEMP, candidate.id + '-map.json');
    const checks = path.join(TEMP, candidate.id + '-checks.json');
    await fs.writeFile(mapping, JSON.stringify({ unitId: candidate.unitId, files }));
    await fs.writeFile(
      checks,
      JSON.stringify({ checks: { typescript: 'PASS' }, evidence: ['tsc --noEmit'], targetHashes }),
    );
    const result = await cli(
      'accept',
      candidate.id,
      '--workspace',
      host,
      '--mapping',
      mapping,
      '--checks',
      checks,
    );
    assert.equal(result.status, 'success', JSON.stringify(result));
    return result;
  };
  const runtimeImports = async (host) => {
    const found = [];
    for (const file of await fs.readdir(host, { recursive: true })) {
      if (!/\.tsx?$/.test(file) || file.includes('node_modules') || file.includes('/runtime/'))
        continue;
      if (/from '[^']*\/runtime\//.test(await fs.readFile(path.join(host, file), 'utf8')))
        found.push(file);
    }
    return found;
  };

  // 1. Blank Expo host: compat home page with its counter, wired through the shell's registry.
  const expo = path.join(TEMP, 'expo-host');
  assert.equal((await cli('init', source, '-o', expo, '--host', 'expo')).created, true);
  await fs.symlink(nodeModules, path.join(expo, 'node_modules'), 'dir');
  await typecheck(expo, 'Blank Expo shell');
  const expoHome = await cli(
    'convert',
    'page',
    'pages/home/index',
    '--workspace',
    expo,
    '--deps',
    'include',
  );
  assert.equal(expoHome.status, 'success');
  for (const artifact of expoHome.artifacts) await write(expo, artifact.path, contentOf(artifact));
  await edit(expo, 'src/navigation/screens.tsx', (text) =>
    text
      .replace(
        "import { Text, View } from 'react-native';",
        "import { Text, View } from 'react-native';\nimport PagesHomeIndex from '../generated/screens/PagesHomeIndex';",
      )
      .replace(
        'export const screens: ScreenEntry[] = [',
        "export const screens: ScreenEntry[] = [\n  { name: 'pages/home/index', component: PagesHomeIndex, options: { title: 'Home' } },",
      ),
  );
  // Compat pages navigate through the Runtime bridge; the host registers it once.
  await edit(expo, 'App.tsx', (text) =>
    [
      "import { CommonActions, StackActions } from '@react-navigation/native';",
      "import { flushNavigatorBridge, registerNavigatorBridge } from './src/generated/runtime/adapters/navigation';",
      text.replace(
        '<NavigationContainer ref={navigationRef}>',
        '<NavigationContainer ref={navigationRef} onReady={flushNavigatorBridge}>',
      ),
      `registerNavigatorBridge({
  isReady: () => navigationRef.isReady(),
  navigate: (route, params) => navigationRef.dispatch(StackActions.push(route, params)),
  replace: (route, params) => navigationRef.dispatch(StackActions.replace(route, params)),
  goBack: (delta) => {
    for (let i = 0; i < delta && navigationRef.canGoBack(); i++) navigationRef.goBack();
  },
  switchTab: (route) => navigationRef.dispatch(CommonActions.navigate({ name: route })),
  reLaunch: (route, params) => navigationRef.resetRoot({ index: 0, routes: [{ name: route, params }] }),
});
`,
    ].join('\n'),
  );
  assert.match(
    await fs.readFile(path.join(expo, 'App.tsx'), 'utf8'),
    /onReady=\{flushNavigatorBridge\}/,
  );
  await typecheck(expo, 'Expo host with the compat home page');
  await accept(expo, expoHome.candidate, (p) => (p.endsWith('.map') ? undefined : [p]));

  // 2. Existing RN host: native home page reusing the host counter and route names.
  const existing = path.join(TEMP, 'existing-host');
  await fs.cp(path.join(ROOT, 'fixtures/hosts/existing-rn'), existing, { recursive: true });
  await fs.symlink(nodeModules, path.join(existing, 'node_modules'), 'dir');
  await typecheck(existing, 'Existing host fixture');
  await cli('init', source, '-o', existing);
  const home = await cli(
    'convert',
    'page',
    'pages/home/index',
    '--workspace',
    existing,
    '--strategy',
    'native',
  );
  assert.equal(home.status, 'success');
  assert.deepEqual(
    home.dependencies.filter((d) => d.kind === 'runtime'),
    [],
  );
  const integrated = (p) => !p.endsWith('.map');
  // The host's adaptations: reuse its Counter and its route names.
  const adapt = (artifact) =>
    String(contentOf(artifact))
      .replace(
        "from '../../components/ComponentsCounterIndex'",
        "from '../../../components/Counter'",
      )
      .replace("'pages/detail/index'", "'Detail'");
  for (const artifact of home.artifacts.filter((a) => integrated(a.path)))
    await write(existing, artifact.path, adapt(artifact));
  await edit(existing, 'App.tsx', (text) =>
    text.replace(
      "from './src/screens/HomeScreen'",
      "from './src/generated/screens/PagesHomeIndex'",
    ),
  );
  await typecheck(existing, 'Existing host with the native home page');
  await accept(existing, home.candidate, (p) => (integrated(p) ? [p] : undefined));

  // 3. A compat page coexists with the native one in the same host.
  const about = await cli('convert', 'page', 'pages/about/index', '--workspace', existing);
  assert.equal(about.candidate.request?.strategy ?? 'compat', 'compat');
  for (const artifact of about.artifacts.filter((a) => integrated(a.path)))
    await write(existing, artifact.path, contentOf(artifact));
  await edit(existing, 'src/navigation/types.ts', (text) =>
    text.replace('Detail: { id: string };', 'Detail: { id: string };\n  About: undefined;'),
  );
  await edit(existing, 'App.tsx', (text) =>
    text
      .replace(
        "import DetailScreen from './src/screens/DetailScreen';",
        "import DetailScreen from './src/screens/DetailScreen';\nimport AboutScreen from './src/generated/screens/PagesAboutIndex';",
      )
      .replace(
        '<Stack.Screen name="Detail" component={DetailScreen} />',
        '<Stack.Screen name="Detail" component={DetailScreen} />\n        <Stack.Screen name="About" component={AboutScreen} />',
      ),
  );
  await typecheck(existing, 'Existing host with compat and native pages');
  await accept(existing, about.candidate, (p) => (integrated(p) ? [p] : undefined));
  const status = new Map(
    (await cli('status', '--workspace', existing)).units.map((u) => [u.id, u]),
  );
  assert.deepEqual(
    [status.get('page:pages/home/index').strategy, status.get('page:pages/home/index').runtime],
    ['native', []],
  );
  assert.equal(status.get('page:pages/about/index').strategy, 'compat');
  assert.ok(status.get('page:pages/about/index').runtime.includes('wxml'));

  // 4. A source change syncs the native page without bringing the Runtime back.
  const homeJs = path.join(source, 'pages/home/index.js');
  await fs.writeFile(
    homeJs,
    (await fs.readFile(homeJs, 'utf8')).replace("'Welcome'", "'Welcome back'"),
  );
  const changes = await cli('changes', '--workspace', existing);
  assert.equal(changes.units.find((u) => u.id === 'page:pages/home/index').state, 'changed');
  const next = await cli('convert', 'page', 'pages/home/index', '--workspace', existing);
  const diff = await cli('diff', 'page:pages/home/index', '--workspace', existing);
  assert.equal(diff.candidate.id, next.candidate.id);
  assert.deepEqual(
    [diff.runtime.strategy.candidate, diff.runtime.candidate, diff.runtime.reintroduced],
    ['native', [], []],
  );
  const changed = diff.files.filter((f) => !['unchanged', 'omitted'].includes(f.action));
  assert.ok(changed.length > 0, 'expected a changed file');
  for (const file of changed) {
    // The hook carries a host route name, so its change is ported; untouched files apply as is.
    const expected = file.generated.endsWith('usePagesHomeIndex.ts') ? 'port' : 'apply';
    assert.equal(file.action, expected, JSON.stringify(file));
    assert.doesNotMatch(file.patch ?? '', /runtime\//);
    const artifact = next.artifacts.find((a) => a.path === file.generated);
    await write(existing, file.targets[0].path, adapt(artifact));
  }
  await typecheck(existing, 'Existing host after syncing the home page');
  await accept(existing, next.candidate, (p) => (integrated(p) ? [p] : undefined));
  assert.deepEqual(
    (await runtimeImports(existing)).filter((f) => !f.includes('PagesAboutIndex')),
    [],
  );
}
