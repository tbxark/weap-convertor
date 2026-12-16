import fs from 'node:fs/promises';
import { rolldown } from 'rolldown';
import path from 'node:path';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'dist/weapp-convertor');

async function collectExternalDependencies() {
  const deps = {};
  const pkgDirs = [
    'apps/cli',
    ...(await fs.readdir(path.join(ROOT, 'packages'), { withFileTypes: true }))
      .filter((p) => p.isDirectory())
      .map((p) => path.join('packages', p.name)),
  ];
  for (const dir of pkgDirs) {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, dir, 'package.json'), 'utf8'));
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      if (!name.startsWith('@weapp-convertor/')) {
        deps[name] = version;
      }
    }
  }
  return Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
}

async function main() {
  const rootPkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const externalDeps = await collectExternalDependencies();
  const externalNames = new Set(Object.keys(externalDeps));

  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const isExternal = (id) => {
    if (id.startsWith('node:')) return true;
    const pkgName = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0];
    return externalNames.has(pkgName);
  };

  const entries = {
    index: 'compiler',
    plugin: 'core',
    node: 'node',
    browser: 'host-browser',
    'react-native': 'target-react-native',
  };
  const exports = {};
  for (const [entry, pkg] of Object.entries(entries)) {
    exports[entry === 'index' ? '.' : './' + entry] = {
      types: './types/' + pkg + '/index.d.ts',
      default: './' + entry + '.js',
    };
  }
  // Preserve relative references inside each package, rebase workspace type imports.
  for (const pkg of await fs.readdir(path.join(ROOT, 'packages'))) {
    const dir = path.join(ROOT, 'packages', pkg, 'dist');
    const dest = path.join(OUT_DIR, 'types', pkg);
    await fs.mkdir(dest, { recursive: true });
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith('.d.ts')) continue;
      const text = await fs.readFile(path.join(dir, file), 'utf8');
      await fs.writeFile(
        path.join(dest, file),
        text
          .replace(/@weapp-convertor\/([\w-]+)/g, '../$1/index.js')
          .replace(/\/\/# sourceMappingURL=.*/g, ''),
      );
    }
  }
  const bundle = await rolldown({
    input: {
      bin: path.join(ROOT, 'apps/cli/dist/bin.js'),
      ...Object.fromEntries(
        Object.entries(entries).map(([name, pkg]) => [
          name,
          path.join(ROOT, 'packages', pkg, 'dist/index.js'),
        ]),
      ),
      worker: path.join(ROOT, 'packages/host-browser/dist/worker.js'),
    },
    platform: 'node',
    external: isExternal,
  });

  try {
    await bundle.write({
      dir: OUT_DIR,
      format: 'esm',
      entryFileNames: '[name].js',
      chunkFileNames: 'chunks/[name]-[hash].js',
    });
  } finally {
    await bundle.close();
  }

  // Ensure executable bit and single clean shebang on bin.js
  const binPath = path.join(OUT_DIR, 'bin.js');
  let binContent = await fs.readFile(binPath, 'utf8');
  binContent = binContent.replace(/^#!.*\n/, '');
  await fs.writeFile(binPath, `#!/usr/bin/env node\n${binContent}`, 'utf8');
  await fs.chmod(binPath, 0o755);

  // Verify no workspace @weapp-convertor/* imports leaked into the bundle
  const outFiles = await fs.readdir(OUT_DIR, { recursive: true });
  for (const rel of outFiles) {
    if (!String(rel).endsWith('.js')) continue;
    const text = await fs.readFile(path.join(OUT_DIR, String(rel)), 'utf8');
    if (/@weapp-convertor\//.test(text)) {
      throw new Error(`Bundled file "${rel}" still contains @weapp-convertor/ import`);
    }
  }

  const pkgJson = {
    name: 'weapp-convertor',
    version: rootPkg.version,
    description:
      'Static compiler translating WeChat MiniProgram code into natively maintainable React Native (TSX) and custom targets',
    type: 'module',
    author: rootPkg.author ?? 'tbxark',
    license: rootPkg.license ?? 'MIT',
    engines: rootPkg.engines ?? { node: '>=22.12.0' },
    bin: {
      'weapp-convertor': './bin.js',
      'weapp-convert': './bin.js',
    },
    main: './index.js',
    types: './types/compiler/index.d.ts',
    exports,
    files: ['*.js', 'types', 'chunks', 'docs', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
    dependencies: externalDeps,
  };

  await fs.writeFile(path.join(OUT_DIR, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`);
  await fs.cp(path.join(ROOT, 'docs'), path.join(OUT_DIR, 'docs'), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'README.md'), path.join(OUT_DIR, 'README.md'));
  await fs.copyFile(path.join(ROOT, 'LICENSE'), path.join(OUT_DIR, 'LICENSE'));
  await fs.copyFile(
    path.join(ROOT, 'THIRD_PARTY_NOTICES.md'),
    path.join(OUT_DIR, 'THIRD_PARTY_NOTICES.md'),
  );

  console.log(
    `Built standalone weapp-convertor@${pkgJson.version} package at ${path.relative(ROOT, OUT_DIR)}`,
  );
}

await main();
