import { COMPILER_VERSION, type CompilationContext } from './context.js';
import { sha256, stableStringify } from './hash.js';
import type { Diagnostic } from './diagnostics.js';

interface Entry<T> {
  value: T;
  diagnostics: Diagnostic[];
  dependencies: [string, string | boolean][];
}

// Cache only stages with serializable output. A negative existence check matters
// when a new file shadows an earlier fallback (for example index.ts vs index.js).
export async function cachedStage<T>(
  ctx: CompilationContext,
  stage: string,
  input: unknown,
  run: (context: CompilationContext) => Promise<T>,
): Promise<T> {
  const { cache, fs: _fs, plugins, targets, signal: _signal, ...config } = ctx.options;
  if (!cache || targets?.length || plugins?.some((p) => !p.cacheKey)) return run(ctx);
  const key = sha256(
    stableStringify([
      COMPILER_VERSION,
      'v1.3',
      stage,
      config,
      ctx.aliases,
      ctx.miniprogramRoot ?? null,
      plugins?.map((p) => [p.name, p.cacheKey]),
      input,
    ]),
  );
  const source = ctx.fs;
  const raw = await cache.read(key).catch(() => undefined);
  if (raw) {
    let entry: Entry<T> | undefined;
    try {
      entry = JSON.parse(raw);
    } catch {
      /* Interrupted or obsolete cache write. */
    }
    if (
      entry &&
      Array.isArray(entry.dependencies) &&
      Array.isArray(entry.diagnostics) &&
      'value' in entry
    ) {
      let valid = true;
      for (const [path, expected] of entry.dependencies) {
        ctx.checkAborted();
        const exists = await source.exists(path);
        if (
          typeof expected === 'boolean'
            ? exists !== expected
            : !exists || sha256(await source.readText(path)) !== expected
        ) {
          valid = false;
          break;
        }
      }
      if (valid) {
        for (const diagnostic of entry.diagnostics) ctx.addDiagnostic(diagnostic);
        return entry.value;
      }
    }
  }
  const dependencies: Entry<T>['dependencies'] = [];
  const diagnostics: Diagnostic[] = [];
  const value = await run({
    ...ctx,
    addDiagnostic(d) {
      diagnostics.push(d);
      ctx.addDiagnostic(d);
    },
    fs: {
      exists: async (path) => {
        const exists = await source.exists(path);
        dependencies.push([path, exists]);
        return exists;
      },
      readText: async (path) => {
        const data = await source.readText(path);
        dependencies.push([path, sha256(data)]);
        return data;
      },
      readBinary: source.readBinary.bind(source),
      list: source.list.bind(source),
      ...(source.realpath ? { realpath: source.realpath.bind(source) } : {}),
    },
  });
  ctx.checkAborted();
  await cache.write(key, JSON.stringify({ value, dependencies, diagnostics })).catch(() => {});
  return value;
}
