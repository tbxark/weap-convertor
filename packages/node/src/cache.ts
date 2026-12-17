import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256, type StageCache } from '@weapp-convertor/core';
const keyPattern = /^[0-9a-f]{64}$/;
// The bundled package has hashed chunks. In a checkout, include each compiled workspace module.
let fingerprint: Promise<string> | undefined;
async function buildFingerprint() {
  const here = path.dirname(import.meta.filename);
  const bundled = path.basename(here) === 'chunks';
  const root = bundled ? here : path.resolve(here, '../..');
  const paths = bundled
    ? (await fs.readdir(root)).filter((f) => f.endsWith('.js'))
    : (
        await Promise.all(
          (await fs.readdir(root)).map(async (name) =>
            (await fs.readdir(path.join(root, name, 'dist')).catch(() => []))
              .filter((file) => file.endsWith('.js'))
              .map((file) => path.join(name, 'dist', file)),
          ),
        )
      ).flat();
  if (!paths.length) throw new Error('Missing build fingerprint');
  if (bundled) return sha256(paths.sort().join('\n'));
  return sha256(
    (
      await Promise.all(
        paths.sort().map(async (file) => sha256(await fs.readFile(path.join(root, file)))),
      )
    ).join('\n'),
  );
}
export function createNodeCache(base = process.cwd()) {
  const root = path.resolve(base, '.weapp-convertor/cache/v1');
  const memory = new Map<string, string>();
  const counters = { hits: 0, misses: 0 };
  async function directory(create = false) {
    let current = path.resolve(base);
    for (const segment of ['.weapp-convertor', 'cache', 'v1']) {
      current = path.join(current, segment);
      if (create)
        await fs.mkdir(current, { mode: 0o700 }).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
      const stat = await fs.lstat(current).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (!stat) return false;
      if (!stat.isDirectory()) throw new Error('Invalid cache directory ' + current);
    }
    return true;
  }
  const remember = (key: string, value: string) => {
    if (memory.size >= 256) memory.delete(memory.keys().next().value!);
    memory.set(key, value);
  };
  const store: StageCache = {
    async read(key) {
      key = sha256((await (fingerprint ??= buildFingerprint())) + key);
      if (!keyPattern.test(key)) throw new Error('Invalid cache key');
      let data = memory.get(key);
      if (!data && (await directory())) {
        const file = path.join(root, key);
        if ((await fs.lstat(file).catch(() => null))?.isFile()) {
          data = await fs.readFile(file, 'utf8');
          remember(key, data);
        }
      }
      if (data) counters.hits++;
      else counters.misses++;
      return data;
    },
    async write(key, value) {
      key = sha256((await (fingerprint ??= buildFingerprint())) + key);
      if (!keyPattern.test(key)) throw new Error('Invalid cache key');
      remember(key, value);
      await directory(true);
      const tmp = path.join(root, randomUUID());
      try {
        await fs.writeFile(tmp, value, { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, path.join(root, key));
      } catch (err) {
        await fs.unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
  };
  async function stats(clean = false) {
    let bytes = 0,
      entries = 0;
    if (clean) memory.clear();
    if (await directory())
      for (const name of await fs.readdir(root)) {
        if (!keyPattern.test(name)) continue;
        const file = path.join(root, name),
          stat = await fs.lstat(file);
        if (!stat.isFile()) continue;
        entries++;
        bytes += stat.size;
        if (clean) await fs.unlink(file);
      }
    return { root, entries, bytes, ...counters };
  }
  return { ...store, stats };
}
