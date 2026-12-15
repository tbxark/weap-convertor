export type RuntimeTemplateId =
  | 'path'
  | 'state'
  | 'useInstance'
  | 'wxml'
  | 'adapters/request'
  | 'adapters/storage'
  | 'adapters/ui'
  | 'adapters/navigation'
  | 'adapters/system'
  | 'adapters/unsupported'
  | 'adapters/app';

export interface RuntimeTemplate {
  id: RuntimeTemplateId;
  targetPath: string;
  content: string;
  dependencies: Record<string, string>;
}

const PATH_TS = `const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARRAY_INDEX = 10000;

export type PathSegment = string | number;

export function parseDataPath(path: string): PathSegment[] {
  if (!path || typeof path !== 'string') {
    throw new Error('Data path must be a non-empty string');
  }
  const segments: PathSegment[] = [];
  let i = 0;

  while (i < path.length) {
    if (path[i] === '.') {
      i++;
      continue;
    }
    if (path[i] === '[') {
      const close = path.indexOf(']', i + 1);
      if (close === -1) {
        throw new Error(\`Unclosed bracket in data path: "\${path}"\`);
      }
      const rawIdx = path.slice(i + 1, close).trim();
      if (!/^\\d+$/.test(rawIdx)) {
        throw new Error(\`Invalid array index "\${rawIdx}" in data path: "\${path}"\`);
      }
      const idx = Number(rawIdx);
      if (idx < 0 || idx > MAX_ARRAY_INDEX) {
        throw new Error(\`Array index out of bounds (\${idx}) in data path: "\${path}"\`);
      }
      segments.push(idx);
      i = close + 1;
      continue;
    }

    let end = i;
    while (end < path.length && path[end] !== '.' && path[end] !== '[') {
      end++;
    }
    const key = path.slice(i, end);
    if (FORBIDDEN_SEGMENTS.has(key)) {
      throw new Error(\`Forbidden prototype segment "\${key}" in data path: "\${path}"\`);
    }
    segments.push(key);
    i = end;
  }

  if (segments.length === 0) {
    throw new Error(\`Empty data path: "\${path}"\`);
  }
  return segments;
}

export function getByPath(root: unknown, path: string): unknown {
  const segments = parseDataPath(path);
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof seg === 'number') {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[seg];
    } else {
      if (typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

export function setByPathImmutable<T extends Record<string, unknown>>(
  root: T,
  path: string,
  value: unknown,
): T {
  const segments = parseDataPath(path);

  function updateAt(node: unknown, depth: number): unknown {
    if (depth === segments.length) {
      return value;
    }
    const seg = segments[depth]!;
    if (typeof seg === 'number') {
      const arr = Array.isArray(node) ? [...node] : [];
      arr[seg] = updateAt(arr[seg], depth + 1);
      return arr;
    }
    const base =
      node !== null && typeof node === 'object' && !Array.isArray(node)
        ? { ...(node as Record<string, unknown>) }
        : {};
    base[seg] = updateAt(base[seg], depth + 1);
    return base;
  }

  return updateAt(root, 0) as T;
}
`;

const STATE_TS = `import { getByPath, setByPathImmutable } from './path';

export type DataPatch = Readonly<Record<string, unknown>>;

export interface Snapshot<S extends object> {
  readonly revision: number;
  readonly data: Readonly<S>;
}

export interface ObserverRegistration {
  targets: string[];
  wildcard: boolean;
  handler: (...args: unknown[]) => void;
}

export interface InstanceStore<S extends object> {
  getSnapshot(): Snapshot<S>;
  subscribe(listener: () => void): () => void;
  read(): Readonly<S>;
  patch(patch: DataPatch, callback?: () => void): void;
  updateProps(props: Readonly<Record<string, unknown>>): void;
  markCommitted(revision: number): void;
  dispose(): void;
}

interface PendingCallback {
  revision: number;
  fn: () => void;
}

function matchesObserverTarget(target: string, changedKey: string): boolean {
  if (target === '**') return true;
  if (target === changedKey) return true;
  if (target.endsWith('.**')) {
    const prefix = target.slice(0, -3);
    return changedKey === prefix || changedKey.startsWith(prefix + '.') || changedKey.startsWith(prefix + '[');
  }
  if (changedKey.startsWith(target + '.') || changedKey.startsWith(target + '[')) {
    return true;
  }
  return false;
}

export function createInstanceStore<S extends Record<string, unknown>>(
  initialData: S,
  observers: ObserverRegistration[] = [],
  options: { maxTransactions?: number } = {},
): InstanceStore<S> {
  const maxTransactions = options.maxTransactions ?? 50;
  let logicalData: S = { ...initialData };
  let snapshot: Snapshot<S> = { revision: 0, data: logicalData };
  const listeners = new Set<() => void>();
  const pendingCallbacks: PendingCallback[] = [];
  let disposed = false;
  let transactionDepth = 0;
  const queuedPatches: Array<{ patch: DataPatch; callback?: () => void }> = [];

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function applyPatchInternal(patchObj: DataPatch, callback?: () => void): void {
    const changedKeys = Object.keys(patchObj);
    let nextData: S = { ...logicalData };
    for (const key of changedKeys) {
      nextData = setByPathImmutable(nextData, key, patchObj[key]);
    }
    logicalData = nextData;
    const nextRevision = snapshot.revision + 1;
    snapshot = { revision: nextRevision, data: logicalData };

    if (callback) {
      pendingCallbacks.push({ revision: nextRevision, fn: callback });
    }

    for (const obs of observers) {
      const triggered = obs.targets.some((t) =>
        changedKeys.some((ck) => matchesObserverTarget(t, ck)),
      );
      if (triggered) {
        const args = obs.targets.map((t) => (t === '**' ? logicalData : getByPath(logicalData, t)));
        obs.handler(...args);
      }
    }
  }

  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read() {
      return logicalData;
    },
    patch(patchObj, callback) {
      if (disposed) {
        return;
      }
      if (transactionDepth > 0) {
        if (queuedPatches.length >= maxTransactions) {
          throw new Error(\`Observer/setData re-entrancy limit (\${maxTransactions}) exceeded\`);
        }
        queuedPatches.push({ patch: patchObj, ...(callback ? { callback } : {}) });
        return;
      }

      transactionDepth++;
      try {
        applyPatchInternal(patchObj, callback);
        let processed = 1;
        while (queuedPatches.length > 0) {
          if (processed >= maxTransactions) {
            throw new Error(\`Observer/setData re-entrancy limit (\${maxTransactions}) exceeded\`);
          }
          const next = queuedPatches.shift()!;
          processed++;
          applyPatchInternal(next.patch, next.callback);
        }
      } finally {
        transactionDepth--;
      }

      notifyListeners();
    },
    updateProps(props) {
      if (disposed) return;
      let changed = false;
      const next: Record<string, unknown> = { ...logicalData };
      for (const [k, v] of Object.entries(props)) {
        if (!Object.is(next[k], v)) {
          next[k] = v;
          changed = true;
        }
      }
      if (changed) {
        logicalData = next as S;
        snapshot = { revision: snapshot.revision + 1, data: logicalData };
      }
    },
    markCommitted(revision) {
      if (disposed) return;
      while (pendingCallbacks.length > 0 && pendingCallbacks[0]!.revision <= revision) {
        const item = pendingCallbacks.shift()!;
        item.fn();
      }
    },
    dispose() {
      disposed = true;
      pendingCallbacks.length = 0;
      queuedPatches.length = 0;
      listeners.clear();
    },
  };
}
`;

const USE_INSTANCE_TS = `import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createInstanceStore, type InstanceStore, type ObserverRegistration } from './state';

export function useInstance<S extends Record<string, unknown>>(
  createInitialData: () => S,
  createObservers?: (store: InstanceStore<S>) => ObserverRegistration[],
): { store: InstanceStore<S>; data: Readonly<S>; revision: number } {
  const storeRef = useRef<InstanceStore<S> | null>(null);
  if (storeRef.current === null) {
    const observers: ObserverRegistration[] = [];
    const store = createInstanceStore(createInitialData(), observers);
    if (createObservers) {
      observers.push(...createObservers(store));
    }
    storeRef.current = store;
  }

  const store = storeRef.current;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useLayoutEffect(() => {
    store.markCommitted(snapshot.revision);
  }, [store, snapshot.revision]);

  useEffect(() => {
    return () => {
      // Cleanup on final unmount; in StrictMode re-mount, storeRef persists unless disposed
      // Pending callbacks are cleared only on explicit dispose if needed
    };
  }, [store]);

  return { store, data: snapshot.data, revision: snapshot.revision };
}
`;

const WXML_TS = `export interface WxmlEvent<
  TDetail = Record<string, unknown>,
  TDataset = Record<string, unknown>,
> {
  type: string;
  detail: TDetail;
  currentTarget: {
    id?: string;
    dataset: TDataset;
  };
}

export function createWxmlEvent<
  TDetail = Record<string, unknown>,
  TDataset = Record<string, unknown>,
>(type: string, detail: TDetail, dataset: TDataset, id?: string): WxmlEvent<TDetail, TDataset> {
  return {
    type,
    detail,
    currentTarget: {
      ...(id !== undefined ? { id } : {}),
      dataset,
    },
  };
}

export function toWxmlText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return String(value);
}

export function assertArray<T>(value: T[] | null | undefined, label = 'wx:for'): T[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(\`Expected array for \${label}, received \${typeof value}\`);
  }
  return value;
}
`;

const ADAPTER_REQUEST_TS = `export interface WxRequestOptions<T = unknown> {
  url: string;
  data?: unknown;
  header?: Record<string, string>;
  timeout?: number;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'PATCH';
  dataType?: 'json' | 'text';
  success?: (res: { data: T; statusCode: number; header: Record<string, string> }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}

export interface WxRequestTask {
  abort(): void;
}

export function wxRequest<T = unknown>(options: WxRequestOptions<T>): WxRequestTask {
  const controller = new AbortController();
  const timeoutMs = options.timeout ?? 60000;
  let aborted = false;
  const timer = setTimeout(() => {
    aborted = true;
    controller.abort();
  }, timeoutMs);

  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(options.header ?? {}) };
  let url = options.url;
  let body: string | undefined;

  if (options.data !== undefined) {
    if (method === 'GET' || method === 'HEAD') {
      if (typeof options.data === 'object' && options.data !== null) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(options.data as Record<string, unknown>)) {
          if (v !== undefined && v !== null) params.append(k, String(v));
        }
        const qs = params.toString();
        if (qs) url += (url.includes('?') ? '&' : '?') + qs;
      }
    } else if (typeof options.data === 'string') {
      body = options.data;
    } else {
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
      body = JSON.stringify(options.data);
    }
  }

  void (async () => {
    let outcome: unknown;
    let successPayload: { data: T; statusCode: number; header: Record<string, string> } | null = null;
    let failPayload: { errMsg: string } | null = null;

    try {
      const response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const text = await response.text();
      let parsed: unknown = text;
      if ((options.dataType ?? 'json') === 'json') {
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = text;
        }
      }
      const respHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        respHeaders[k] = v;
      });
      successPayload = {
        data: parsed as T,
        statusCode: response.status,
        header: respHeaders,
      };
      outcome = successPayload;
    } catch (err) {
      clearTimeout(timer);
      const reason = aborted ? 'request:fail timeout' : \`request:fail \${err instanceof Error ? err.message : String(err)}\`;
      failPayload = { errMsg: reason };
      outcome = failPayload;
    }

    try {
      if (successPayload) {
        options.success?.(successPayload);
      } else if (failPayload) {
        options.fail?.(failPayload);
      }
    } finally {
      options.complete?.(outcome);
    }
  })();

  return {
    abort() {
      clearTimeout(timer);
      controller.abort();
    },
  };
}
`;

const ADAPTER_STORAGE_TS = `export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  clear?(): Promise<void>;
}

const memoryFallback = new Map<string, string>();
let storageProvider: AsyncStorageLike = {
  async getItem(key) {
    return memoryFallback.get(key) ?? null;
  },
  async setItem(key, value) {
    memoryFallback.set(key, value);
  },
  async removeItem(key) {
    memoryFallback.delete(key);
  },
  async clear() {
    memoryFallback.clear();
  },
};

export function configureStorageProvider(provider: AsyncStorageLike): void {
  storageProvider = provider;
}

export async function wxSetStorage(options: {
  key: string;
  data: unknown;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): Promise<void> {
  let ok = false;
  let failErr: { errMsg: string } | null = null;
  try {
    await storageProvider.setItem(options.key, JSON.stringify(options.data));
    ok = true;
  } catch (err) {
    failErr = { errMsg: \`setStorage:fail \${err instanceof Error ? err.message : String(err)}\` };
  }
  try {
    if (ok) options.success?.();
    else if (failErr) options.fail?.(failErr);
  } finally {
    options.complete?.();
  }
}

export async function wxGetStorage<T = unknown>(options: {
  key: string;
  success?: (res: { data: T }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): Promise<void> {
  let result: { data: T } | null = null;
  let failErr: { errMsg: string } | null = null;
  try {
    const raw = await storageProvider.getItem(options.key);
    if (raw === null) {
      failErr = { errMsg: 'getStorage:fail data not found' };
    } else {
      result = { data: JSON.parse(raw) as T };
    }
  } catch (err) {
    failErr = { errMsg: \`getStorage:fail \${err instanceof Error ? err.message : String(err)}\` };
  }
  try {
    if (result) options.success?.(result);
    else if (failErr) options.fail?.(failErr);
  } finally {
    options.complete?.();
  }
}

export async function wxRemoveStorage(options: {
  key: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): Promise<void> {
  let ok = false;
  let failErr: { errMsg: string } | null = null;
  try {
    await storageProvider.removeItem(options.key);
    ok = true;
  } catch (err) {
    failErr = { errMsg: \`removeStorage:fail \${err instanceof Error ? err.message : String(err)}\` };
  }
  try {
    if (ok) options.success?.();
    else if (failErr) options.fail?.(failErr);
  } finally {
    options.complete?.();
  }
}
`;

const ADAPTER_UI_TS = `import { Alert } from 'react-native';

export interface ToastProvider {
  showToast(options: { title: string; duration?: number; icon?: string }): void;
  hideToast(): void;
  showLoading(options: { title?: string }): void;
  hideLoading(): void;
}

let customUiProvider: ToastProvider | null = null;

export function configureUiProvider(provider: ToastProvider): void {
  customUiProvider = provider;
}

export function wxShowToast(options: {
  title: string;
  icon?: 'success' | 'error' | 'loading' | 'none';
  duration?: number;
  success?: () => void;
  complete?: () => void;
}): void {
  try {
    if (customUiProvider) {
      customUiProvider.showToast(options);
    } else {
      console.info('[Toast]', options.title);
    }
    options.success?.();
  } finally {
    options.complete?.();
  }
}

export function wxHideToast(options?: { success?: () => void; complete?: () => void }): void {
  try {
    customUiProvider?.hideToast();
    options?.success?.();
  } finally {
    options?.complete?.();
  }
}

export function wxShowLoading(options: {
  title?: string;
  success?: () => void;
  complete?: () => void;
}): void {
  try {
    if (customUiProvider) {
      customUiProvider.showLoading(options);
    } else {
      console.info('[Loading]', options.title ?? '');
    }
    options.success?.();
  } finally {
    options.complete?.();
  }
}

export function wxHideLoading(options?: { success?: () => void; complete?: () => void }): void {
  try {
    customUiProvider?.hideLoading();
    options?.success?.();
  } finally {
    options?.complete?.();
  }
}

export function wxShowModal(options: {
  title?: string;
  content?: string;
  showCancel?: boolean;
  cancelText?: string;
  confirmText?: string;
  success?: (res: { confirm: boolean; cancel: boolean }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  const buttons: Array<{ text: string; style?: 'cancel' | 'default'; onPress?: () => void }> = [];
  if (options.showCancel !== false) {
    buttons.push({
      text: options.cancelText ?? 'Cancel',
      style: 'cancel',
      onPress: () => {
        try {
          options.success?.({ confirm: false, cancel: true });
        } finally {
          options.complete?.();
        }
      },
    });
  }
  buttons.push({
    text: options.confirmText ?? 'OK',
    style: 'default',
    onPress: () => {
      try {
        options.success?.({ confirm: true, cancel: false });
      } finally {
        options.complete?.();
      }
    },
  });

  Alert.alert(options.title ?? '', options.content ?? '', buttons, { cancelable: false });
}
`;

const ADAPTER_NAVIGATION_TS = `export interface NavigatorBridge {
  navigate(routeId: string, params: Record<string, string>): void;
  replace(routeId: string, params: Record<string, string>): void;
  goBack(delta: number): void;
  switchTab(routeId: string): void;
  reLaunch(routeId: string, params: Record<string, string>): void;
}

let bridge: NavigatorBridge | null = null;

export function registerNavigatorBridge(next: NavigatorBridge): void {
  bridge = next;
}

export function parseWechatUrl(rawUrl: string): { routeId: string; params: Record<string, string> } {
  const [rawPath, rawQuery] = rawUrl.split('?');
  const routeId = (rawPath ?? '').replace(/^\\/+/, '');
  const params: Record<string, string> = {};
  if (rawQuery) {
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) {
        params[decodeURIComponent(pair)] = '';
      } else {
        const k = decodeURIComponent(pair.slice(0, eqIdx));
        const v = decodeURIComponent(pair.slice(eqIdx + 1));
        params[k] = v;
      }
    }
  }
  return { routeId, params };
}

export function wxNavigateTo(options: {
  url: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  let errMsg: string | null = null;
  try {
    if (!bridge) throw new Error('Navigator bridge not registered');
    const { routeId, params } = parseWechatUrl(options.url);
    bridge.navigate(routeId, params);
  } catch (err) {
    errMsg = \`navigateTo:fail \${err instanceof Error ? err.message : String(err)}\`;
  }
  try {
    if (!errMsg) options.success?.();
    else options.fail?.({ errMsg });
  } finally {
    options.complete?.();
  }
}

export function wxRedirectTo(options: {
  url: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  let errMsg: string | null = null;
  try {
    if (!bridge) throw new Error('Navigator bridge not registered');
    const { routeId, params } = parseWechatUrl(options.url);
    bridge.replace(routeId, params);
  } catch (err) {
    errMsg = \`redirectTo:fail \${err instanceof Error ? err.message : String(err)}\`;
  }
  try {
    if (!errMsg) options.success?.();
    else options.fail?.({ errMsg });
  } finally {
    options.complete?.();
  }
}

export function wxNavigateBack(options?: {
  delta?: number;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  let errMsg: string | null = null;
  try {
    if (!bridge) throw new Error('Navigator bridge not registered');
    const delta = Math.max(1, Math.floor(options?.delta ?? 1));
    bridge.goBack(delta);
  } catch (err) {
    errMsg = \`navigateBack:fail \${err instanceof Error ? err.message : String(err)}\`;
  }
  try {
    if (!errMsg) options?.success?.();
    else options?.fail?.({ errMsg });
  } finally {
    options?.complete?.();
  }
}

export function wxSwitchTab(options: {
  url: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  let errMsg: string | null = null;
  try {
    if (!bridge) throw new Error('Navigator bridge not registered');
    const { routeId } = parseWechatUrl(options.url);
    bridge.switchTab(routeId);
  } catch (err) {
    errMsg = \`switchTab:fail \${err instanceof Error ? err.message : String(err)}\`;
  }
  try {
    if (!errMsg) options.success?.();
    else options.fail?.({ errMsg });
  } finally {
    options.complete?.();
  }
}

export function wxReLaunch(options: {
  url: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  let errMsg: string | null = null;
  try {
    if (!bridge) throw new Error('Navigator bridge not registered');
    const { routeId, params } = parseWechatUrl(options.url);
    bridge.reLaunch(routeId, params);
  } catch (err) {
    errMsg = \`reLaunch:fail \${err instanceof Error ? err.message : String(err)}\`;
  }
  try {
    if (!errMsg) options.success?.();
    else options.fail?.({ errMsg });
  } finally {
    options.complete?.();
  }
}
`;

const ADAPTER_SYSTEM_TS = `import { Dimensions, Platform } from 'react-native';

export interface SystemInfoSubset {
  platform: string;
  system: string;
  windowWidth: number;
  windowHeight: number;
  screenWidth: number;
  screenHeight: number;
  pixelRatio: number;
}

export function wxGetSystemInfoSync(): SystemInfoSubset {
  const win = Dimensions.get('window');
  const scr = Dimensions.get('screen');
  return {
    platform: Platform.OS,
    system: \`\${Platform.OS} \${String(Platform.Version)}\`,
    windowWidth: win.width,
    windowHeight: win.height,
    screenWidth: scr.width,
    screenHeight: scr.height,
    pixelRatio: win.scale,
  };
}

export function wxGetSystemInfo(options?: {
  success?: (res: SystemInfoSubset) => void;
  complete?: () => void;
}): void {
  try {
    const info = wxGetSystemInfoSync();
    options?.success?.(info);
  } finally {
    options?.complete?.();
  }
}

export function wxGetWindowInfo(): {
  pixelRatio: number;
  screenWidth: number;
  screenHeight: number;
  windowWidth: number;
  windowHeight: number;
} {
  const win = Dimensions.get('window');
  const scr = Dimensions.get('screen');
  return {
    pixelRatio: win.scale,
    screenWidth: scr.width,
    screenHeight: scr.height,
    windowWidth: win.width,
    windowHeight: win.height,
  };
}

export function wxGetDeviceInfo(): { platform: string; system: string } {
  return {
    platform: Platform.OS,
    system: \`\${Platform.OS} \${String(Platform.Version)}\`,
  };
}

export function wxGetAppBaseInfo(): { language: string; version: string } {
  return {
    language: 'zh_CN',
    version: '1.0.0',
  };
}
`;

const ADAPTER_UNSUPPORTED_TS = `export class UnsupportedCapabilityError extends Error {
  readonly capability: string;
  constructor(capability: string, message?: string) {
    super(message ?? \`WeChat capability "\${capability}" requires manual migration in React Native\`);
    this.name = 'UnsupportedCapabilityError';
    this.capability = capability;
  }
}

export function unsupportedCapability(capability: string): never {
  throw new UnsupportedCapabilityError(capability);
}
`;

const ADAPTER_APP_TS = `import { createContext, useContext } from 'react';

export interface AppInstance<G extends Record<string, unknown> = Record<string, unknown>> {
  globalData: G;
}

export const AppContext = createContext<AppInstance | null>(null);

export function useAppInstance<G extends Record<string, unknown> = Record<string, unknown>>(): AppInstance<G> {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('AppContext is not mounted; wrap root App with AppContext.Provider');
  }
  return ctx as AppInstance<G>;
}
`;

export const RUNTIME_TEMPLATES: Record<RuntimeTemplateId, RuntimeTemplate> = {
  path: {
    id: 'path',
    targetPath: 'src/generated/runtime/path.ts',
    content: PATH_TS,
    dependencies: {},
  },
  state: {
    id: 'state',
    targetPath: 'src/generated/runtime/state.ts',
    content: STATE_TS,
    dependencies: {},
  },
  useInstance: {
    id: 'useInstance',
    targetPath: 'src/generated/runtime/useInstance.ts',
    content: USE_INSTANCE_TS,
    dependencies: { react: '^19.0.0' },
  },
  wxml: {
    id: 'wxml',
    targetPath: 'src/generated/runtime/wxml.ts',
    content: WXML_TS,
    dependencies: {},
  },
  'adapters/request': {
    id: 'adapters/request',
    targetPath: 'src/generated/runtime/adapters/request.ts',
    content: ADAPTER_REQUEST_TS,
    dependencies: {},
  },
  'adapters/storage': {
    id: 'adapters/storage',
    targetPath: 'src/generated/runtime/adapters/storage.ts',
    content: ADAPTER_STORAGE_TS,
    dependencies: {},
  },
  'adapters/ui': {
    id: 'adapters/ui',
    targetPath: 'src/generated/runtime/adapters/ui.ts',
    content: ADAPTER_UI_TS,
    dependencies: {},
  },
  'adapters/navigation': {
    id: 'adapters/navigation',
    targetPath: 'src/generated/runtime/adapters/navigation.ts',
    content: ADAPTER_NAVIGATION_TS,
    dependencies: {},
  },
  'adapters/system': {
    id: 'adapters/system',
    targetPath: 'src/generated/runtime/adapters/system.ts',
    content: ADAPTER_SYSTEM_TS,
    dependencies: {},
  },
  'adapters/unsupported': {
    id: 'adapters/unsupported',
    targetPath: 'src/generated/runtime/adapters/unsupported.ts',
    content: ADAPTER_UNSUPPORTED_TS,
    dependencies: {},
  },
  'adapters/app': {
    id: 'adapters/app',
    targetPath: 'src/generated/runtime/adapters/app.ts',
    content: ADAPTER_APP_TS,
    dependencies: {},
  },
};

export function getRuntimeTemplate(id: RuntimeTemplateId): RuntimeTemplate {
  return RUNTIME_TEMPLATES[id];
}
