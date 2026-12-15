import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'dist/weapp-convertor');

async function collectExternalDependencies() {
  const deps = {};
  const pkgDirs = [
    'apps/cli',
    ...(await fs.readdir(path.join(ROOT, 'packages'))).map((p) => path.join('packages', p)),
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

  const vitePkg = require.resolve(
    path.join(ROOT, 'apps/playground/node_modules/vite/package.json'),
  );
  const rolldownPath = createRequire(vitePkg).resolve('rolldown');
  const { rolldown } = await import(rolldownPath);

  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const isExternal = (id) => {
    if (id.startsWith('node:')) return true;
    const pkgName = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0];
    return externalNames.has(pkgName);
  };

  const bundle = await rolldown({
    input: {
      bin: path.join(ROOT, 'apps/cli/dist/bin.js'),
      index: path.join(ROOT, 'apps/cli/dist/index.js'),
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
    exports: {
      '.': {
        default: './index.js',
      },
    },
    files: ['bin.js', 'index.js', 'chunks', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
    dependencies: externalDeps,
  };

  await fs.writeFile(path.join(OUT_DIR, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`);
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
