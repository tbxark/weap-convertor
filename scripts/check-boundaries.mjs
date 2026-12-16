import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();

const ALLOWED_INTERNAL_DEPS = {
  core: [],
  'compiler-template': ['@weapp-convertor/core'],
  'compiler-script': ['@weapp-convertor/core'],
  'compiler-style': ['@weapp-convertor/core'],
  'compiler-config': ['@weapp-convertor/core'],
  'compiler-wxs': ['@weapp-convertor/core'],
  runtime: [],
  'target-react-native': [
    '@weapp-convertor/core',
    '@weapp-convertor/runtime',
    '@weapp-convertor/compiler-style',
  ],
  compiler: [
    '@weapp-convertor/core',
    '@weapp-convertor/compiler-template',
    '@weapp-convertor/compiler-script',
    '@weapp-convertor/compiler-style',
    '@weapp-convertor/compiler-config',
    '@weapp-convertor/compiler-wxs',
    '@weapp-convertor/target-react-native',
  ],
  'host-browser': ['@weapp-convertor/core', '@weapp-convertor/compiler'],
  node: ['@weapp-convertor/core', '@weapp-convertor/compiler'],
};

const errors = [];

async function walkTs(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walkTs(full)));
    else if (/\.(ts|tsx|mts|cts)$/.test(e.name) && !e.name.endsWith('.test.ts')) files.push(full);
  }
  return files;
}

for (const [pkg, allowed] of Object.entries(ALLOWED_INTERNAL_DEPS)) {
  const pkgDir = path.join(ROOT, 'packages', pkg);
  const pkgJson = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const deps = Object.keys(pkgJson.dependencies ?? {}).filter((d) =>
    d.startsWith('@weapp-convertor/'),
  );
  for (const d of deps) {
    if (!allowed.includes(d)) {
      errors.push(`Package "${pkg}" has disallowed workspace dependency "${d}"`);
    }
  }

  const tsFiles = await walkTs(path.join(pkgDir, 'src'));
  for (const file of tsFiles) {
    const content = await fs.readFile(file, 'utf8');
    if (pkg === 'core') {
      if (/from\s+['"](node:|fs|path|react|react-native|@tarojs)/.test(content)) {
        errors.push(
          `Core file "${path.relative(ROOT, file)}" imports forbidden Node/React/RN/Taro module`,
        );
      }
    }
    if (/from\s+['"]@weapp-convertor\/[^'"]+\/src\//.test(content)) {
      errors.push(`Deep /src/ cross-package import in "${path.relative(ROOT, file)}"`);
    }
    if (/from\s+['"]\.\.\/\.\.\/packages\//.test(content)) {
      errors.push(`Relative cross-package import in "${path.relative(ROOT, file)}"`);
    }
  }
}

if (errors.length > 0) {
  console.error('Boundary checks failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log('Boundary checks passed for all packages.');
