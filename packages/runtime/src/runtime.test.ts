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
    createWxmlEvent: (
      type: string,
      detail: unknown,
      dataset: unknown,
      id?: string,
      native?: object,
    ) => unknown;
  };

  return { pathMod, stateMod, wxmlMod, compile };
}

describe('@weapp-convertor/runtime templates', () => {
  it('maps changed touches independently from active contacts', () => {
    const { wxmlMod } = loadRuntimeModules();
    const e = wxmlMod.createWxmlEvent('touchend', {}, { row: 3 }, 'item', {
      timestamp: 91,
      touches: [],
      changedTouches: [{ identifier: '1', pageX: 17, pageY: 5 }],
    });
    expect(e).toMatchObject({
      timeStamp: 91,
      touches: [],
      changedTouches: [{ identifier: 1, clientX: 17, clientY: 5 }],
      currentTarget: { dataset: { row: 3 }, id: 'item' },
    });
  });
  it('exports an animation with cumulative step times and consumes the pending frames', () => {
    const { compile } = loadRuntimeModules();
    interface Builder {
      opacity(n: number): Builder;
      step(overrides?: object): Builder;
      export(): object;
    }
    const { wxCreateAnimation } = compile(getRuntimeTemplate('adapters/animation').content, {}) as {
      wxCreateAnimation(options: object): Builder;
    };
    const animation = wxCreateAnimation({ duration: 100 });
    animation.opacity(0).step().opacity(1).step({ duration: 300 });
    expect(animation.export()).toMatchObject({
      animationDuration: 400,
      animationName: { '25%': { opacity: 0 }, '100%': { opacity: 1 } },
    });
    expect(animation.export()).toMatchObject({ animationDuration: 0, animationName: {} });
  });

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

  it('queues navigation until the bridge is registered and ready, then runs it in order', () => {
    const { compile } = loadRuntimeModules();
    type Callbacks = { success?: () => void; fail?: (e: { errMsg: string }) => void };
    const nav = compile(getRuntimeTemplate('adapters/navigation').content, {}) as {
      registerNavigatorBridge: (b: Record<string, unknown>) => void;
      flushNavigatorBridge: () => void;
      wxRedirectTo: (o: { url: string } & Callbacks) => void;
      wxNavigateTo: (o: { url: string } & Callbacks) => void;
      wxNavigateBack: (o?: { delta?: number } & Callbacks) => void;
    };
    const log: string[] = [];
    // An entry page's first onLoad runs before the host registers the bridge.
    nav.wxRedirectTo({ url: '/pages/login/index?from=a%20b', success: () => log.push('ok:1') });
    nav.wxNavigateTo({ url: '/pages/x/index', fail: (e) => log.push(e.errMsg) });
    expect(log).toEqual([]);

    let isReady = false;
    nav.registerNavigatorBridge({
      isReady: () => isReady,
      navigate: (route: string) => {
        log.push('push:' + route);
        throw new Error('no such route');
      },
      replace: (route: string, params: Record<string, string>) =>
        log.push('replace:' + route + ':' + params.from),
      goBack: (delta: number) => log.push('back:' + delta),
    });
    // Registered but the container is not ready yet: still queued.
    nav.wxNavigateBack({ delta: 2 });
    expect(log).toEqual([]);

    isReady = true;
    nav.flushNavigatorBridge();
    expect(log).toEqual([
      'replace:pages/login/index:a b',
      'ok:1',
      'push:pages/x/index',
      'navigateTo:fail no such route',
      'back:2',
    ]);
    // Once ready, calls run immediately.
    nav.wxNavigateBack();
    expect(log.at(-1)).toBe('back:1');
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

it('passes the subtree to wildcard observers and observes replacement of parent data', () => {
  const { stateMod } = loadRuntimeModules();
  const seen: unknown[] = [];
  const store = stateMod.createInstanceStore({ user: { name: 'old' } }, [
    { targets: ['user.**', 'user.name'], wildcard: true, handler: (...args) => seen.push(args) },
    { targets: ['user.name'], wildcard: false, handler: (val) => seen.push(val) },
  ]);
  store.patch({ user: { name: 'next' } });
  store.patch({ 'user.name': 'last' });
  expect(seen).toEqual([[{ name: 'next' }, 'next'], 'next', [{ name: 'last' }, 'last'], 'last']);
});

it('shares one Expo store between sync and async calls, preserving JSON-like strings', async () => {
  const { compile } = loadRuntimeModules();
  const data = new Map<string, string>();
  const set = (key: string, value: string) => {
    data.set(key, value);
  };
  const get = (key: string) => data.get(key) ?? null;
  const storage = compile(getRuntimeTemplate('adapters/storage').content, {
    'expo-sqlite/kv-store': {
      __esModule: true,
      default: {
        getItemSync: get,
        setItemSync: set,
        getItem: get,
        setItem: set,
        removeItemSync: (key: string) => data.delete(key),
      },
    },
  }) as {
    wxSetStorage(options: object): Promise<void>;
    wxGetStorage(options: object): Promise<void>;
    wxRemoveStorageSync(key: string): void;
    wxSetStorageSync(key: string, value: unknown): void;
    wxGetStorageSync(key: string): unknown;
  };
  for (const value of ['123', 'null', 'true', '{"x":1}', { x: 1 }, 123]) {
    storage.wxSetStorageSync('k', value);
    const results: unknown[] = [];
    await storage.wxGetStorage({
      key: 'k',
      success: (result: { data: unknown }) => results.push(result.data),
    });
    expect(results).toEqual([value]);
    storage.wxRemoveStorageSync('k');
    expect(storage.wxGetStorageSync('k')).toBe('');
    await storage.wxSetStorage({ key: 'k', data: value });
    expect(storage.wxGetStorageSync('k')).toEqual(value);
  }
});

it('uses native transfer events, reports real file paths and rejects paths outside app storage', async () => {
  const { compile } = loadRuntimeModules();
  let called = 0;
  const adapter = compile(getRuntimeTemplate('adapters/transfer').content, {
    'expo-file-system/legacy': {
      documentDirectory: 'file:///data/',
      cacheDirectory: 'file:///cache/',
      createDownloadResumable(
        _url: string,
        path: string,
        _opts: unknown,
        progress: (o: object) => void,
      ) {
        called++;
        return {
          async downloadAsync() {
            await Promise.resolve();
            progress({ totalBytesWritten: 8, totalBytesExpectedToWrite: 10 });
            return { uri: path, status: 200, headers: {} };
          },
          async cancelAsync() {},
        };
      },
    },
  }) as {
    wxDownloadFile(options: object): {
      abort(): void;
      onProgressUpdate(cb: (p: { progress: number }) => void): void;
    };
  };
  const events: number[] = [];
  function download(filePath: string, abort = false) {
    return new Promise((resolve) => {
      const task = adapter.wxDownloadFile({
        url: 'https://example.com/file',
        filePath,
        complete: resolve,
      });
      task.onProgressUpdate((p) => events.push(p.progress));
      if (abort) task.abort();
    });
  }
  expect(await download('file:///data/../private')).toMatchObject({
    errMsg: expect.stringContaining('app-private'),
  });
  expect(await download('file:///data/test')).toMatchObject({
    statusCode: 200,
    filePath: 'file:///data/test',
  });
  expect(events).toEqual([80]);
  expect(await download('file:///cache/test', true)).toMatchObject({
    errMsg: 'downloadFile:fail abort',
  });
  expect(called).toBe(2);
});

it('dispatches active page bridge actions and UI overlay state cleanly', () => {
  const { compile } = loadRuntimeModules();
  const nav = compile(getRuntimeTemplate('adapters/navigation').content, {}) as {
    registerActivePageBridge: (b: Record<string, unknown>) => () => void;
    wxSetNavigationBarTitle: (o: { title: string; success?: () => void }) => void;
    wxSetNavigationBarColor: (o: {
      frontColor: string;
      backgroundColor: string;
      success?: () => void;
    }) => void;
    wxPageScrollTo: (o: { scrollTop: number; duration?: number }) => void;
    wxStopPullDownRefresh: () => void;
  };
  const calls: unknown[] = [];
  const release = nav.registerActivePageBridge({
    setOptions: (opts: unknown) => calls.push(['setOptions', opts]),
    scrollTo: (opts: unknown) => calls.push(['scrollTo', opts]),
    stopPullDownRefresh: () => calls.push(['stopRefresh']),
  });
  nav.wxSetNavigationBarTitle({ title: 'Orders' });
  nav.wxSetNavigationBarColor({ frontColor: '#000000', backgroundColor: '#FEFDF1' });
  nav.wxPageScrollTo({ scrollTop: 120, duration: 200 });
  nav.wxStopPullDownRefresh();
  release();
  expect(calls).toEqual([
    ['setOptions', { title: 'Orders' }],
    [
      'setOptions',
      {
        headerTintColor: '#000000',
        headerStyle: { backgroundColor: '#FEFDF1' },
        headerTitleStyle: { color: '#000000' },
      },
    ],
    ['scrollTo', { scrollTop: 120, duration: 200 }],
    ['stopRefresh'],
  ]);

  const ui = compile(getRuntimeTemplate('adapters/ui').content, {
    'react-native': {
      ActionSheetIOS: { showActionSheetWithOptions: () => {} },
      Alert: { alert: () => {} },
      Platform: { OS: 'ios' },
    },
  }) as {
    subscribeUiHost: (fn: (s: Record<string, unknown>) => void) => () => void;
    wxShowActionSheet: (o: {
      itemList: string[];
      success?: (r: { tapIndex: number }) => void;
    }) => void;
    resolveUiActionSheet: (idx: number | null) => void;
    wxPreviewImage: (o: { urls: string[]; current?: string }) => void;
    closeUiPreviewImage: () => void;
  };
  const states: Array<Record<string, unknown>> = [];
  const unsub = ui.subscribeUiHost((s) => states.push(s));
  let tapped = -1;
  ui.wxShowActionSheet({
    itemList: ['A', 'B'],
    success: (r) => {
      tapped = r.tapIndex;
    },
  });
  expect(states.at(-1)?.actionSheet).toMatchObject({ itemList: ['A', 'B'] });
  ui.resolveUiActionSheet(1);
  expect(tapped).toBe(1);
  ui.wxPreviewImage({ urls: ['https://a.png', 'https://b.png'], current: 'https://b.png' });
  expect(states.at(-1)?.preview).toMatchObject({
    urls: ['https://a.png', 'https://b.png'],
    currentIndex: 1,
  });
  ui.closeUiPreviewImage();
  expect(states.at(-1)?.preview).toBeNull();
  unsub();
});
