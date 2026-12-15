import { createRequire } from 'node:module';
import vm from 'node:vm';
import type * as TypeScript from 'typescript';
import { describe, expect, it } from 'vitest';
import { getRuntimeTemplate } from './index.js';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof TypeScript;

function loadRuntimeModules() {
  const compile = (code: string, mods: Record<string, unknown>) => {
    const js = ts.transpileModule(code, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        strict: true,
      },
    }).outputText;
    const exports: Record<string, unknown> = {};
    const mod = { exports };
    const fn = new vm.Script(
      `(function(exports, require, module) { ${js}\n })`,
    ).runInThisContext() as (
      e: Record<string, unknown>,
      r: (id: string) => unknown,
      m: { exports: Record<string, unknown> },
    ) => void;
    fn(
      exports,
      (id: string) => {
        if (id in mods) return mods[id];
        throw new Error(`Unexpected require: ${id}`);
      },
      mod,
    );
    return mod.exports;
  };

  const pathMod = compile(getRuntimeTemplate('path').content, {}) as {
    parseDataPath: (p: string) => Array<string | number>;
    getByPath: (root: unknown, p: string) => unknown;
    setByPathImmutable: <T extends Record<string, unknown>>(root: T, p: string, val: unknown) => T;
  };

  const stateMod = compile(getRuntimeTemplate('state').content, { './path': pathMod }) as {
    createInstanceStore: <S extends Record<string, unknown>>(
      initial: S,
      observers?: Array<{
        targets: string[];
        wildcard: boolean;
        handler: (...args: unknown[]) => void;
      }>,
      options?: {
        maxTransactions?: number;
        propertyObservers?: Record<string, (newVal: unknown, oldVal: unknown) => void>;
      },
    ) => {
      getSnapshot: () => { revision: number; data: S };
      subscribe: (l: () => void) => () => void;
      read: () => S;
      patch: (p: Record<string, unknown>, cb?: () => void) => void;
      updateProps: (p: Record<string, unknown>) => void;
      markCommitted: (rev: number) => void;
      dispose: () => void;
    };
  };

  const wxmlMod = compile(getRuntimeTemplate('wxml').content, {}) as {
    toWxmlText: (v: unknown) => string;
    assertArray: <T>(v: T[] | null | undefined, label?: string) => T[];
    toWxmlEntries: (v: unknown) => Array<[unknown, string | number]>;
    createWxmlEvent: (type: string, detail: unknown, dataset: unknown, id?: string) => unknown;
  };

  return { pathMod, stateMod, wxmlMod };
}

describe('@weapp-convertor/runtime templates', () => {
  it('supports nested paths, synchronous read, immutable snapshots, and FIFO commit callbacks', () => {
    const { stateMod } = loadRuntimeModules();
    const store = stateMod.createInstanceStore({
      count: 0,
      user: { name: 'Alice' },
      items: [{ title: 'A' }, { title: 'B' }],
    });

    const snap0 = store.getSnapshot();
    const order: string[] = [];

    store.patch({ count: 1, 'user.name': 'Bob', 'items[1].title': 'B2' }, () => order.push('cb1'));
    // Synchronous read must see new value immediately
    expect(store.read().count).toBe(1);
    expect((store.read().user as { name: string }).name).toBe('Bob');
    expect((store.read().items as Array<{ title: string }>)[1]!.title).toBe('B2');
    // Previous snapshot must not be mutated
    expect(snap0.data.count).toBe(0);
    expect((snap0.data.user as { name: string }).name).toBe('Alice');

    // Same-value patch still schedules callback and increments revision
    store.patch({ count: 1 }, () => order.push('cb2'));
    expect(order).toEqual([]);

    store.markCommitted(store.getSnapshot().revision);
    expect(order).toEqual(['cb1', 'cb2']);
  });

  it('isolates multiple instances, handles re-entrant observers, and guards recursion', () => {
    const { stateMod } = loadRuntimeModules();
    const seen: number[] = [];
    const store1 = stateMod.createInstanceStore({ a: 1, doubled: 2 }, [
      {
        targets: ['a'],
        wildcard: false,
        handler: (val) => {
          seen.push(val as number);
          store1.patch({ doubled: (val as number) * 2 });
        },
      },
    ]);
    const store2 = stateMod.createInstanceStore({ a: 100, doubled: 200 });

    store1.patch({ a: 5 });
    expect(seen).toEqual([5]);
    expect(store1.read().doubled).toBe(10);
    expect(store2.read().a).toBe(100);

    // Infinite observer loop hits maxTransactions
    const cyclic = stateMod.createInstanceStore(
      { n: 0 },
      [
        {
          targets: ['n'],
          wildcard: false,
          handler: (n) => {
            cyclic.patch({ n: (n as number) + 1 });
          },
        },
      ],
      { maxTransactions: 5 },
    );
    expect(() => cyclic.patch({ n: 1 })).toThrow(/re-entrancy limit/i);
  });

  it('blocks prototype pollution and invalid array indices', () => {
    const { pathMod } = loadRuntimeModules();
    expect(() => pathMod.parseDataPath('__proto__.polluted')).toThrow(/Forbidden/);
    expect(() => pathMod.parseDataPath('constructor.prototype')).toThrow(/Forbidden/);
    expect(() => pathMod.parseDataPath('items[-1].name')).toThrow(/Invalid array index/);
    expect(() => pathMod.parseDataPath('items[999999].name')).toThrow(/out of bounds/);
  });

  it('cancels pending callbacks and ignores updates after dispose()', () => {
    const { stateMod } = loadRuntimeModules();
    const store = stateMod.createInstanceStore({ x: 1 });
    let called = false;
    store.patch({ x: 2 }, () => {
      called = true;
    });
    store.dispose();
    store.markCommitted(999);
    store.patch({ x: 3 });
    expect(called).toBe(false);
    expect(store.read().x).toBe(2);
  });

  it('provides accurate wxml text, array guard, and non-array entry helpers', () => {
    const { wxmlMod } = loadRuntimeModules();
    expect(wxmlMod.toWxmlText(null)).toBe('');
    expect(wxmlMod.toWxmlText(undefined)).toBe('');
    expect(wxmlMod.toWxmlText(0)).toBe('0');
    expect(wxmlMod.toWxmlText(false)).toBe('false');
    expect(wxmlMod.assertArray(null)).toEqual([]);
    expect(() => wxmlMod.assertArray('not-arr' as unknown as unknown[])).toThrow(/Expected array/);
    expect(wxmlMod.toWxmlEntries(3)).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
    expect(wxmlMod.toWxmlEntries({ a: 10, b: 20 })).toEqual([
      [10, 'a'],
      [20, 'b'],
    ]);
    expect(wxmlMod.toWxmlEntries('hi')).toEqual([
      ['h', 0],
      ['i', 1],
    ]);
  });

  it('supports escaped data paths and triggers observers + propertyObservers on updateProps', () => {
    const { pathMod, stateMod } = loadRuntimeModules();
    expect(pathMod.parseDataPath('cfg.a\\.b[0]')).toEqual(['cfg', 'a.b', 0]);

    const propEvents: Array<[unknown, unknown]> = [];
    const obsEvents: unknown[] = [];
    const store = stateMod.createInstanceStore(
      { count: 1, label: 'init', synced: 0 },
      [
        {
          targets: ['count'],
          wildcard: false,
          handler: (v) => obsEvents.push(v),
        },
      ],
      {
        propertyObservers: {
          count(nextVal, oldVal) {
            propEvents.push([nextVal, oldVal]);
            store.patch({ synced: (nextVal as number) * 10 });
          },
        },
      },
    );

    let notified = 0;
    store.subscribe(() => {
      notified++;
    });

    // No-op updateProps does not trigger observers or listeners
    store.updateProps({ count: 1 });
    expect(propEvents).toEqual([]);
    expect(obsEvents).toEqual([]);
    expect(notified).toBe(0);

    // Changed prop triggers both propertyObserver(newVal, oldVal) and observer, and flushes queued patch
    store.updateProps({ count: 4 });
    expect(propEvents).toEqual([[4, 1]]);
    expect(obsEvents).toEqual([4]);
    expect(store.read().synced).toBe(40);
    expect(notified).toBe(1);
  });
});
