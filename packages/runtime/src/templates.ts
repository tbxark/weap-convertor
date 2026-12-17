import { expoModules } from './expo-template.js';
export type RuntimeTemplateId =
  | 'path'
  | 'state'
  | 'useInstance'
  | 'wxml'
  | 'components/controls'
  | 'components/drag'
  | 'components/slider'
  | 'components/picker'
  | 'components/video'
  | 'components/webview'
  | 'components/ui-host'
  | 'adapters/animation'
  | 'adapters/request'
  | 'adapters/transfer'
  | 'adapters/storage'
  | 'adapters/clipboard'
  | 'adapters/location'
  | 'adapters/media'
  | 'adapters/media-save'
  | 'adapters/audio'
  | 'adapters/network'
  | 'adapters/ui'
  | 'adapters/navigation'
  | 'adapters/system'
  | 'adapters/unsupported'
  | 'adapters/lifecycle'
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

    let key = '';
    while (i < path.length && path[i] !== '.' && path[i] !== '[') {
      if (path[i] === '\\\\' && i + 1 < path.length) {
        const next = path[i + 1]!;
        if (next === '.' || next === '[' || next === ']' || next === '\\\\') {
          key += next;
          i += 2;
          continue;
        }
      }
      key += path[i]!;
      i++;
    }
    if (FORBIDDEN_SEGMENTS.has(key)) {
      throw new Error(\`Forbidden prototype segment "\${key}" in data path: "\${path}"\`);
    }
    segments.push(key);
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
  handler: (...args: any[]) => void;
}

export type PropertyObserverMap = Record<
  string,
  (newValue: unknown, oldValue: unknown) => void
>;

export interface InstanceStore<S extends object> {
  getSnapshot(): Snapshot<S>;
  subscribe(listener: () => void): () => void;
  read(): S;
  patch(patch: DataPatch, callback?: () => void): void;
  updateProps(props: Readonly<Record<string, unknown>>): void;
  markCommitted(revision: number): void;
  dispose(): void;
  revive?(): void;
}

interface PendingCallback {
  revision: number;
  fn: () => void;
}

function matchesObserverTarget(target: string, changedKey: string): boolean {
  if (target === '**') return true;
  if (target === changedKey || target.startsWith(changedKey + '.') || target.startsWith(changedKey + '[')) return true;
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
  options: { maxTransactions?: number; propertyObservers?: PropertyObserverMap } = {},
): InstanceStore<S> {
  const maxTransactions = options.maxTransactions ?? 50;
  const propertyObservers = options.propertyObservers ?? {};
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

  function runObservers(changedKeys: string[], prevData: S): void {
    const notifiedPropRoots = new Set<string>();
    for (const key of changedKeys) {
      const rootKey = key.split(/[.[]/, 1)[0] ?? key;
      if (notifiedPropRoots.has(rootKey)) continue;
      const propObs = Object.hasOwn(propertyObservers, rootKey)
        ? propertyObservers[rootKey]
        : undefined;
      if (propObs) {
        notifiedPropRoots.add(rootKey);
        const prevVal = prevData[rootKey];
        const nextVal = logicalData[rootKey];
        if (!Object.is(prevVal, nextVal) || key !== rootKey) {
          propObs(nextVal, prevVal);
        }
      }
    }
    for (const obs of observers) {
      const triggered = obs.targets.some((t) =>
        changedKeys.some((ck) => matchesObserverTarget(t, ck)),
      );
      if (triggered) {
        const args = obs.targets.map((t) => (t === '**' ? logicalData : getByPath(logicalData, t.endsWith('.**') ? t.slice(0, -3) : t)));
        obs.handler(...args);
      }
    }
  }

  function flushQueuedPatches(): void {
    let processed = 1;
    while (queuedPatches.length > 0) {
      if (processed >= maxTransactions) {
        throw new Error(\`Observer/setData re-entrancy limit (\${maxTransactions}) exceeded\`);
      }
      const next = queuedPatches.shift()!;
      processed++;
      applyPatchInternal(next.patch, next.callback);
    }
  }

  function applyPatchInternal(patchObj: DataPatch, callback?: () => void): void {
    const prevData = logicalData;
    const changedKeys = Object.keys(patchObj);
    let nextData = logicalData;
    for (const key of changedKeys) {
      nextData = setByPathImmutable(nextData, key, patchObj[key]);
    }
    logicalData = nextData;
    const nextRevision = snapshot.revision + 1;
    snapshot = { revision: nextRevision, data: logicalData };

    if (callback) {
      pendingCallbacks.push({ revision: nextRevision, fn: callback });
    }

    runObservers(changedKeys, prevData);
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
        flushQueuedPatches();
      } finally {
        queuedPatches.length = 0;
        transactionDepth--;
      }

      notifyListeners();
    },
    updateProps(props) {
      if (disposed) return;
      const prevData = logicalData;
      const changedKeys: string[] = [];
      const next: Record<string, unknown> = { ...logicalData };
      for (const [k, v] of Object.entries(props)) {
        if (!Object.is(next[k], v)) {
          next[k] = v;
          changedKeys.push(k);
        }
      }
      if (changedKeys.length > 0) {
        logicalData = next as S;
        snapshot = { revision: snapshot.revision + 1, data: logicalData };
        transactionDepth++;
        try {
          runObservers(changedKeys, prevData);
          flushQueuedPatches();
        } finally {
          queuedPatches.length = 0;
          transactionDepth--;
        }
        notifyListeners();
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
    revive() {
      disposed = false;
    },
  };
}
`;

const USE_INSTANCE_TS = `import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import {
  createInstanceStore,
  type InstanceStore,
  type ObserverRegistration,
  type PropertyObserverMap,
} from './state';

export function useInstance<S extends Record<string, unknown>>(
  createInitialData: () => S,
  createObservers?: (store: InstanceStore<S>) => ObserverRegistration[],
  createPropertyObservers?: (store: InstanceStore<S>) => PropertyObserverMap,
): { store: InstanceStore<S>; data: Readonly<S>; revision: number } {
  const storeRef = useRef<InstanceStore<S> | null>(null);
  const observersRef = useRef<ObserverRegistration[]>([]);
  const propObserversRef = useRef<PropertyObserverMap>({});
  if (storeRef.current === null) {
    storeRef.current = createInstanceStore(createInitialData(), observersRef.current, {
      propertyObservers: propObserversRef.current,
    });
  }

  const store = storeRef.current;
  observersRef.current.length = 0;
  if (createObservers) {
    observersRef.current.push(...createObservers(store));
  }
  for (const k of Object.keys(propObserversRef.current)) {
    delete propObserversRef.current[k];
  }
  if (createPropertyObservers) {
    Object.assign(propObserversRef.current, createPropertyObservers(store));
  }

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useLayoutEffect(() => {
    store.markCommitted(snapshot.revision);
  }, [store, snapshot.revision]);

  useEffect(() => {
    (store as InstanceStore<S> & { revive?: () => void }).revive?.();
    return () => {
      store.dispose();
    };
  }, [store]);

  return { store, data: snapshot.data, revision: snapshot.revision };
}
`;

const WXML_TS = `type NativePoint = {pageX:number;pageY:number;identifier:string|number};
function point({pageX,pageY,identifier}:NativePoint){
 return {pageX,pageY,clientX:pageX,clientY:pageY,identifier:Number(identifier)};
}
export interface WxmlEvent<
  TDetail = Record<string, unknown>,
  TDataset = Record<string, unknown>,
> {
  type: string;
  detail: TDetail;
  touches:ReturnType<typeof point>[];
  changedTouches:ReturnType<typeof point>[];
  timeStamp:number;
  target: {
    id?: string;
    dataset: TDataset;
  };
  currentTarget: {
    id?: string;
    dataset: TDataset;
  };
}

export function createWxmlEvent<
  TDetail = Record<string, unknown>,
  TDataset = Record<string, unknown>,
>(type: string, detail: TDetail, dataset: TDataset, id?: string,native?:{touches:readonly NativePoint[];changedTouches:readonly NativePoint[];timestamp:number}): WxmlEvent<TDetail, TDataset> {
  const targetObj = {
    ...(id !== undefined ? { id } : {}),
    dataset,
  };
  return {
    type,
    detail,
    touches:native?.touches.map(point)??[],
    changedTouches:native?.changedTouches.map(point)??[],
    timeStamp:native?.timestamp??Date.now(),
    target: targetObj,
    currentTarget: targetObj,
  };
}

export function toWxmlText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return String(value);
}

export function assertArray(value: unknown, label = 'wx:for'): any[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(\`Expected array for \${label}, received \${typeof value}\`);
  }
  return value;
}

export function toWxmlEntries(value: number): Array<[number, number]>;
export function toWxmlEntries(value: string): Array<[string, number]>;
export function toWxmlEntries<T>(value: readonly T[]): Array<[T, number]>;
export function toWxmlEntries<T>(value: Record<string, T>): Array<[T, string]>;
export function toWxmlEntries(value: unknown): Array<[unknown, string | number]>;
export function toWxmlEntries(value: unknown): Array<[unknown, string | number]> {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((item, idx) => [item, idx]);
  }
  if (typeof value === 'number') {
    const count = Number.isSafeInteger(value) && value >= 0 && value < 100000 ? value : 0;
    const out: Array<[unknown, number]> = [];
    for (let i = 0; i < count; i++) out.push([i, i]);
    return out;
  }
  if (typeof value === 'string') {
    return [...value].map((ch, idx) => [ch, idx]);
  }
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(([k, v]) => [v, k]);
  }
  return [];
}

const TEXT_ONLY_INLINE_PROPS = new Set([
  'color',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontFamily',
  'lineHeight',
  'letterSpacing',
  'textAlign',
  'textDecorationLine',
  'textTransform',
]);

const NUMERIC_INLINE_PROPS = new Set([
  'opacity',
  'zIndex',
  'flex',
  'flexGrow',
  'flexShrink',
  'aspectRatio',
]);

function parseInlineLength(raw: string, layoutWidth: number, designWidth: number): number | string | undefined {
  const v = raw.trim();
  if (!v) return undefined;
  if (v === 'auto') return 'auto';
  const rpx = /^(-?\\d*\\.?\\d+)rpx$/i.exec(v);
  if (rpx) return (Number(rpx[1]) * layoutWidth) / designWidth;
  const px = /^(-?\\d*\\.?\\d+)px$/i.exec(v);
  if (px) return Number(px[1]);
  if (/^-?\\d*\\.?\\d+%$/.test(v)) return v;
  if (/^-?\\d*\\.?\\d+$/.test(v)) return Number(v);
  return undefined;
}

export function parseInlineStyle(
  raw: unknown,
  layoutWidth = 375,
  designWidth = 750,
  acceptTextProps = false,
): Record<string, any> | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string') return undefined;

  const out: Record<string, any> = {};
  const decls: string[] = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) {
      if (cur.trim()) decls.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) decls.push(cur.trim());

  const setBox = (prefix: 'margin' | 'padding', val: string) => {
    const parts = val.split(/\\s+/).map((p) => parseInlineLength(p, layoutWidth, designWidth)).filter((p) => p !== undefined);
    if (parts.length === 1) {
      out[\`\${prefix}Top\`] = out[\`\${prefix}Right\`] = out[\`\${prefix}Bottom\`] = out[\`\${prefix}Left\`] = parts[0];
    } else if (parts.length === 2) {
      out[\`\${prefix}Top\`] = out[\`\${prefix}Bottom\`] = parts[0];
      out[\`\${prefix}Right\`] = out[\`\${prefix}Left\`] = parts[1];
    } else if (parts.length === 3) {
      out[\`\${prefix}Top\`] = parts[0];
      out[\`\${prefix}Right\`] = out[\`\${prefix}Left\`] = parts[1];
      out[\`\${prefix}Bottom\`] = parts[2];
    } else if (parts.length >= 4) {
      out[\`\${prefix}Top\`] = parts[0];
      out[\`\${prefix}Right\`] = parts[1];
      out[\`\${prefix}Bottom\`] = parts[2];
      out[\`\${prefix}Left\`] = parts[3];
    }
  };

  for (const decl of decls) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const propLower = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).replace(/!important$/i, '').trim();
    if (!propLower || !val || propLower.startsWith('--')) continue;

    if (propLower === 'display') {
      if (val === 'none' || val === 'flex' || val === 'inline-flex') {
        out.display = val === 'inline-flex' ? 'flex' : val;
      }
      continue;
    }
    if (propLower === 'position') {
      out.position = val === 'fixed' ? 'absolute' : val === 'sticky' ? 'relative' : val;
      continue;
    }
    if (propLower === 'visibility') {
      if (val === 'hidden' || val === 'collapse') out.opacity = 0;
      continue;
    }
    if (propLower === 'background' || propLower === 'background-color') {
      if (val === 'none') {
        out.backgroundColor = 'transparent';
      } else if (/gradient\\s*\\(/i.test(val)) {
        const m = val.match(/#[0-9a-f]{3,8}\\b|rgba?\\([^)]+\\)|hsla?\\([^)]+\\)/i);
        if (m) out.backgroundColor = m[0];
      } else {
        out.backgroundColor = val;
      }
      continue;
    }
    if (propLower === 'margin' || propLower === 'padding') {
      setBox(propLower, val);
      continue;
    }
    if (propLower === 'inset') {
      const parts = val.split(/\\s+/).map((p) => parseInlineLength(p, layoutWidth, designWidth)).filter((p) => p !== undefined);
      if (parts.length === 1) {
        out.top = out.right = out.bottom = out.left = parts[0];
      } else if (parts.length === 2) {
        out.top = out.bottom = parts[0];
        out.right = out.left = parts[1];
      } else if (parts.length >= 4) {
        out.top = parts[0];
        out.right = parts[1];
        out.bottom = parts[2];
        out.left = parts[3];
      }
      continue;
    }
    if (propLower === 'transform') {
      if (val === 'none') {
        out.transform = [];
        continue;
      }
      const ops: Array<Record<string, unknown>> = [];
      const fns = val.match(/[a-zA-Z0-9_-]+\\([^)]*\\)/g) ?? [];
      for (const fn of fns) {
        const m = /^([a-zA-Z0-9_-]+)\\(([^)]*)\\)$/.exec(fn);
        if (!m) continue;
        const name = m[1]!;
        const arg = m[2]!.trim();
        if (name === 'translateX' || name === 'translateY') {
          const n = parseInlineLength(arg, layoutWidth, designWidth);
          if (typeof n === 'number') ops.push({ [name]: n });
        } else if (name === 'translate') {
          const [ax, ay] = arg.split(',');
          const nx = ax ? parseInlineLength(ax, layoutWidth, designWidth) : undefined;
          const ny = ay ? parseInlineLength(ay, layoutWidth, designWidth) : undefined;
          if (typeof nx === 'number') ops.push({ translateX: nx });
          if (typeof ny === 'number') ops.push({ translateY: ny });
        } else if (name === 'scale' || name === 'scaleX' || name === 'scaleY') {
          const n = Number(arg);
          if (Number.isFinite(n)) ops.push({ [name]: n });
        } else if (name === 'rotate' || name === 'rotateX' || name === 'rotateY' || name === 'rotateZ') {
          ops.push({ [name]: arg });
        }
      }
      if (ops.length > 0) out.transform = ops;
      continue;
    }

    const camel = propLower.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
    if (!acceptTextProps && TEXT_ONLY_INLINE_PROPS.has(camel)) continue;
    if (camel === 'fontWeight') {
      out.fontWeight = val;
      continue;
    }
    if (NUMERIC_INLINE_PROPS.has(camel)) {
      const n = Number(val);
      if (Number.isFinite(n)) out[camel] = n;
      continue;
    }
    const len = parseInlineLength(val, layoutWidth, designWidth);
    if (len !== undefined) {
      out[camel] = len;
    } else if (/^(?:color|borderColor|borderTopColor|borderBottomColor|borderLeftColor|borderRightColor|flexDirection|flexWrap|justifyContent|alignItems|alignSelf|overflow|textAlign|borderStyle)$/.test(camel)) {
      out[camel] = val;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
`;

const TRANSFER_API = `export interface WxTransferProgress {
  progress: number;
  totalBytesSent?: number;
  totalBytesExpectedToSend?: number;
  totalBytesWritten?: number;
  totalBytesExpectedToWrite?: number;
}

export interface WxTransferTask {
  abort(): void;
  onProgressUpdate(cb: (res: WxTransferProgress) => void): void;
  offProgressUpdate(cb: (res: WxTransferProgress) => void): void;
  onHeadersReceived(cb: (res: { header: Record<string, string> }) => void): void;
  offHeadersReceived(cb: (res: { header: Record<string, string> }) => void): void;
}

export interface WxUploadFileOptions {
  url: string;
  filePath: string;
  name: string;
  header?: Record<string, string>;
  formData?: Record<string, string>;
  timeout?: number;
  fileName?: string;
  mimeType?: string;
  success?: (res: { data: string; statusCode: number }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}

export interface WxDownloadFileOptions {
  url: string;
  header?: Record<string, string>;
  timeout?: number;
  filePath?: string;
  success?: (res: { tempFilePath: string; filePath?: string; statusCode: number }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}

function createTransferTask(controller: AbortController) {
  const progressListeners = new Set<(res: WxTransferProgress) => void>();
  const headersListeners = new Set<(res: { header: Record<string, string> }) => void>();
  let aborted = false;

  return {
    get isAborted() {
      return aborted;
    },
    emitProgress(res: WxTransferProgress) {
      for (const cb of progressListeners) cb(res);
    },
    emitHeaders(header: Record<string, string>) {
      for (const cb of headersListeners) cb({ header });
    },
    task: {
      abort() {
        aborted = true;
        controller.abort();
      },
      onProgressUpdate(cb: (res: WxTransferProgress) => void) {
        progressListeners.add(cb);
      },
      offProgressUpdate(cb: (res: WxTransferProgress) => void) {
        progressListeners.delete(cb);
      },
      onHeadersReceived(cb: (res: { header: Record<string, string> }) => void) {
        headersListeners.add(cb);
      },
      offHeadersReceived(cb: (res: { header: Record<string, string> }) => void) {
        headersListeners.delete(cb);
      },
    } satisfies WxTransferTask,
  };
}

type Transfer=ReturnType<typeof createTransferTask>;
interface Result {statusCode:number;data?:string;tempFilePath?:string;filePath?:string}
function start<T extends Result>(name:string,options:{timeout?:number;success?:(res:T)=>void;fail?:(err:{errMsg:string})=>void;complete?:(res:unknown)=>void},run:(bridge:Transfer,signal:AbortSignal)=>Promise<T>):WxTransferTask {
 const controller=new AbortController();
 const bridge=createTransferTask(controller);
 const timer=setTimeout(()=>bridge.task.abort(),options.timeout??60000);
 let settled=false;
 function finish(value:T|{errMsg:string}){
  if(settled)return;
  settled=true;clearTimeout(timer);
  try{if('errMsg' in value)options.fail?.(value);else options.success?.(value);}
  finally{options.complete?.(value);}
 }
 controller.signal.addEventListener('abort',()=>finish({errMsg:name+':fail abort'}),{once:true});
 void run(bridge,controller.signal).then(finish,err=>finish({errMsg:name+':fail '+String(err)}));
 return bridge.task;
}
let sequence=0;
function temporary(){return cacheRoot+'/weapp-'+Date.now()+'-'+(++sequence);}
function privatePath(input:string){
 const decoded=decodeURIComponent(input);
 if(decoded.includes('\\\\')||decoded.includes('%')||decoded.split('/').some(p=>p==='..'||p==='.')||![cacheRoot,USER_DATA_PATH].some(root=>root&&input.startsWith(root+'/')&&input.length>root.length+1))throw new Error('Expected an app-private file path');
 return input;
}
function progress(done:number,total:number){
 return total>0?Math.max(0,Math.min(100,Math.floor(done/total*100))):0;
}
interface Callback<T>{success?:(result:T)=>void;fail?:(error:{errMsg:string})=>void;complete?:(result:unknown)=>void}
function operation<T>(o:Callback<T>,execute:()=>Promise<T>){
 void Promise.resolve().then(execute).then(value=>{try{o.success?.(value);}finally{o.complete?.(value);}},err=>{
  const failure={errMsg:String(err)};try{o.fail?.(failure);}finally{o.complete?.(failure);}
 });
}
type FileArg<T=void>=Callback<T>&{filePath:string;encoding?:'utf8'|'base64'};
type PathArg<T=void>=Callback<T>&{dirPath:string;recursive?:boolean};
export function wxGetFileSystemManager(){
 return {
 readFile(o:FileArg<{data:string}>){operation(o,async()=>({data:await read(privatePath(o.filePath),o.encoding??'utf8')}));},
 writeFile(o:FileArg&{data:string|ArrayBuffer}){operation(o,async()=>{const path=privatePath(o.filePath);if(o.data instanceof ArrayBuffer){await write(path,toBase64(new Uint8Array(o.data)),'base64');}else{await write(path,o.data,o.encoding??'utf8');}});},
 saveFile(o:Callback<{savedFilePath:string}>&{tempFilePath:string;filePath?:string}){operation(o,async()=>{const savedFilePath=privatePath(o.filePath??USER_DATA_PATH+'/saved-'+Date.now()+'-'+(++sequence));await move(privatePath(o.tempFilePath),savedFilePath);return {savedFilePath};});},
 rename(o:Callback<void>&{oldPath:string;newPath:string}){operation(o,()=>move(privatePath(o.oldPath),privatePath(o.newPath)));},
 copyFile(o:Callback<void>&{srcPath:string;destPath:string}){operation(o,()=>copy(privatePath(o.srcPath),privatePath(o.destPath)));},
 mkdir(o:PathArg){operation(o,()=>mkdir(privatePath(o.dirPath),!!o.recursive));},
 rmdir(o:PathArg){operation(o,async()=>{const dir=privatePath(o.dirPath);if(!o.recursive&&(await list(dir)).length)throw new Error('Directory not empty');await remove(dir);});},
 readdir(o:PathArg<{files:string[]}>){operation(o,async()=>({files:await list(o.dirPath===USER_DATA_PATH?USER_DATA_PATH:privatePath(o.dirPath))}));},
 stat(o:Callback<{stats:{size:number;isDirectory():boolean;isFile():boolean}}>&{path:string}){operation(o,async()=>({stats:await stat(privatePath(o.path))}));},
 unlink(o:FileArg){operation(o,async()=>{const path=privatePath(o.filePath);if((await stat(path)).isDirectory())throw new Error('Expected file');await remove(path);});},
 };
}

export function wxSaveFile(o:Callback<{savedFilePath:string}>&{tempFilePath:string;filePath?:string}){
 wxGetFileSystemManager().saveFile(o);
}

`;
const ADAPTER_TRANSFER_TS =
  `import * as FS from 'expo-file-system/legacy';
export const USER_DATA_PATH=(FS.documentDirectory??'').replace(/\\/$/,'');
const cacheRoot=(FS.cacheDirectory??'').replace(/\\/$/,'');
const read=(path:string,encoding:'utf8'|'base64')=>FS.readAsStringAsync(path,{encoding});
const write=(path:string,value:string,encoding:'utf8'|'base64')=>FS.writeAsStringAsync(path,value,{encoding});
function toBase64(bytes:Uint8Array){const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';let out='';for(let i=0;i<bytes.length;i+=3){const a=bytes[i]!,b=bytes[i+1]??0,c=bytes[i+2]??0;out+=chars[a>>2]!+chars[((a&3)<<4)|(b>>4)]!+(i+1<bytes.length?chars[((b&15)<<2)|(c>>6)]!:'=')+(i+2<bytes.length?chars[c&63]!:'=');}return out;}
const move=(from:string,to:string)=>FS.moveAsync({from,to});
const copy=(from:string,to:string)=>FS.copyAsync({from,to});
const mkdir=(path:string,recursive:boolean)=>FS.makeDirectoryAsync(path,{intermediates:recursive});
const list=FS.readDirectoryAsync;
const remove=FS.deleteAsync;
async function stat(path:string){
 const info=await FS.getInfoAsync(path);
 if(!info.exists)throw new Error('File missing');
 return {size:info.size,isDirectory:()=>info.isDirectory,isFile:()=>!info.isDirectory};
}
export function wxDownloadFile(o:WxDownloadFileOptions){
 return start('downloadFile',o,async(b,signal)=>{
  const path=privatePath(o.filePath??temporary());
  const job=FS.createDownloadResumable(o.url,path,{headers:o.header},p=>b.emitProgress({...p,progress:progress(p.totalBytesWritten,p.totalBytesExpectedToWrite)}));
  signal.addEventListener('abort',()=>{void job.cancelAsync().catch(()=>{});},{once:true});
  const result=await job.downloadAsync();
  if(!result)throw new Error('Download cancelled');
  b.emitHeaders(result.headers);
  return {statusCode:result.status,tempFilePath:result.uri,...(o.filePath?{filePath:result.uri}:{})};
 });
}
export function wxUploadFile(o:WxUploadFileOptions){
 return start('uploadFile',o,async(b,signal)=>{
  const job=FS.createUploadTask(o.url,o.filePath,{uploadType:FS.FileSystemUploadType.MULTIPART,fieldName:o.name,parameters:o.formData,headers:o.header,mimeType:o.mimeType},p=>b.emitProgress({...p,progress:progress(p.totalBytesSent,p.totalBytesExpectedToSend)}));
  signal.addEventListener('abort',()=>{void job.cancelAsync().catch(()=>{});},{once:true});
  const result=await job.uploadAsync();
  if(!result)throw new Error('Upload cancelled');
  b.emitHeaders(result.headers);
  return {statusCode:result.status,data:result.body};
 });
}
` + TRANSFER_API;

const COMPONENTS_CONTROLS_TSX = `import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ImageProps,
  type ImageStyle,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableProps,
  type ScrollViewProps,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

export interface WxProgressProps {
  nativeID?: string;
  percent?: number | string;
  showInfo?: boolean;
  borderRadius?: number | string;
  fontSize?: number | string;
  strokeWidth?: number | string;
  activeColor?: string;
  color?: string;
  backgroundColor?: string;
  style?: StyleProp<ViewStyle>;
}

export function WxProgress({
  nativeID,
  percent = 0,
  showInfo = false,
  borderRadius = 0,
  fontSize = 16,
  strokeWidth = 6,
  activeColor,
  color = '#09BB07',
  backgroundColor = '#EBEBEB',
  style,
}: WxProgressProps) {
  const numericPercent = Number(percent);
  const clamped = Number.isFinite(numericPercent)
    ? Math.max(0, Math.min(100, numericPercent))
    : 0;
  const height = Number(strokeWidth) || 6;
  const radius = Number(borderRadius) || 0;
  const infoSize = Number(fontSize) || 16;

  return (
    <View nativeID={nativeID} style={[controlsStyles.progressRow, style]}>
      <View
        style={[
          controlsStyles.progressTrack,
          { height, borderRadius: radius, backgroundColor },
        ]}
      >
        <View
          style={{
            height,
            borderRadius: radius,
            width: \`\${clamped}%\` as \`\${number}%\`,
            backgroundColor: activeColor ?? color,
          }}
        />
      </View>
      {showInfo ? (
        <Text style={[controlsStyles.progressInfo, { fontSize: infoSize }]}>
          {\`\${Math.round(clamped)}%\`}
        </Text>
      ) : null}
    </View>
  );
}

interface CheckboxGroupCtx {
  register: (value: string, checked: boolean) => void;
  unregister: (value: string) => void;
  toggle: (value: string, nextChecked: boolean) => void;
}

const CheckboxGroupContext = createContext<CheckboxGroupCtx | null>(null);

export interface WxCheckboxGroupProps {
  nativeID?: string;
  onChange?: (value: string[]) => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxCheckboxGroup({ nativeID, onChange, style, children }: WxCheckboxGroupProps) {
  const valuesRef = useRef<Map<string, boolean>>(new Map());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const register = useCallback((value: string, checked: boolean) => {
    valuesRef.current.set(value, checked);
  }, []);

  const unregister = useCallback((value: string) => {
    valuesRef.current.delete(value);
  }, []);

  const toggle = useCallback((value: string, nextChecked: boolean) => {
    valuesRef.current.set(value, nextChecked);
    const selected: string[] = [];
    for (const [k, v] of valuesRef.current.entries()) {
      if (v) selected.push(k);
    }
    onChangeRef.current?.(selected);
  }, []);

  const ctxValue = useMemo(() => ({ register, unregister, toggle }), [register, unregister, toggle]);

  return (
    <CheckboxGroupContext.Provider value={ctxValue}>
      <View nativeID={nativeID} style={style}>
        {children}
      </View>
    </CheckboxGroupContext.Provider>
  );
}

export interface WxCheckboxProps {
  nativeID?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  color?: string;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxCheckbox({
  nativeID,
  value = '',
  checked = false,
  disabled = false,
  color = '#09BB07',
  onPress,
  style,
  children,
}: WxCheckboxProps) {
  const group = useContext(CheckboxGroupContext);
  const groupRef = useRef(group);
  groupRef.current = group;
  const [isChecked, setIsChecked] = useState(Boolean(checked));
  const checkedRef = useRef(Boolean(checked));
  checkedRef.current = isChecked;

  useEffect(() => {
    const next = Boolean(checked);
    setIsChecked(next);
    groupRef.current?.register(value, next);
  }, [checked, value]);

  useEffect(() => {
    groupRef.current?.register(value, checkedRef.current);
    return () => {
      groupRef.current?.unregister(value);
    };
  }, [value]);

  const handlePress = () => {
    if (disabled) return;
    const next = !isChecked;
    setIsChecked(next);
    group?.toggle(value, next);
    onPress?.();
  };

  return (
    <Pressable
      nativeID={nativeID}
      disabled={disabled}
      onPress={handlePress}
      style={[controlsStyles.choiceRow, disabled ? controlsStyles.disabled : undefined, style]}
    >
      <View
        style={[
          controlsStyles.checkboxBox,
          isChecked ? { backgroundColor: color, borderColor: color } : undefined,
        ]}
      >
        {isChecked ? <Text style={controlsStyles.checkmark}>✓</Text> : null}
      </View>
      {typeof children === 'string' || typeof children === 'number' ? (
        <Text>{String(children)}</Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

interface RadioGroupCtx {
  selected: string | null;
  select: (value: string) => void;
  syncChecked: (value: string) => void;
}

const RadioGroupContext = createContext<RadioGroupCtx | null>(null);

export interface WxRadioGroupProps {
  nativeID?: string;
  onChange?: (value: string) => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxRadioGroup({ nativeID, onChange, style, children }: WxRadioGroupProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const select = useCallback((value: string) => {
    setSelected(value);
    onChangeRef.current?.(value);
  }, []);

  const syncChecked = useCallback((value: string) => {
    setSelected((prev) => (prev === value ? prev : value));
  }, []);

  const ctxValue = useMemo(() => ({ selected, select, syncChecked }), [selected, select, syncChecked]);

  return (
    <RadioGroupContext.Provider value={ctxValue}>
      <View nativeID={nativeID} style={style}>
        {children}
      </View>
    </RadioGroupContext.Provider>
  );
}

export interface WxRadioProps {
  nativeID?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  color?: string;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxRadio({
  nativeID,
  value = '',
  checked = false,
  disabled = false,
  color = '#09BB07',
  onPress,
  style,
  children,
}: WxRadioProps) {
  const group = useContext(RadioGroupContext);
  const syncCheckedRef = useRef(group?.syncChecked);
  syncCheckedRef.current = group?.syncChecked;
  const [localChecked, setLocalChecked] = useState(Boolean(checked));

  useEffect(() => {
    if (checked) {
      if (syncCheckedRef.current) syncCheckedRef.current(value);
      else setLocalChecked(true);
    } else if (!syncCheckedRef.current) {
      setLocalChecked(false);
    }
  }, [checked, value]);

  const active = group ? group.selected === value : localChecked;

  const handlePress = () => {
    if (disabled) return;
    if (group) group.select(value);
    else setLocalChecked(true);
    onPress?.();
  };

  return (
    <Pressable
      nativeID={nativeID}
      disabled={disabled}
      onPress={handlePress}
      style={[controlsStyles.choiceRow, disabled ? controlsStyles.disabled : undefined, style]}
    >
      <View
        style={[
          controlsStyles.radioOuter,
          active ? { borderColor: color } : undefined,
        ]}
      >
        {active ? <View style={[controlsStyles.radioInner, { backgroundColor: color }]} /> : null}
      </View>
      {typeof children === 'string' || typeof children === 'number' ? (
        <Text>{String(children)}</Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

export interface WxRichTextNode {
  type?: string;
  text?: string;
  name?: string;
  attrs?: Record<string, string>;
  children?: WxRichTextNode[];
}

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function parseSimpleRichHtml(html: string): WxRichTextNode[] {
  const out: WxRichTextNode[] = [];
  const stripped = decodeBasicHtmlEntities(
    html
      .replace(/<br\\s*\\/?>/gi, '\\n')
      .replace(/<\\/(p|div|li|h[1-6])>/gi, '\\n')
      .replace(/<[^>]+>/g, ''),
  );
  if (stripped) {
    out.push({ type: 'text', text: stripped });
  }
  return out;
}

const RICH_INLINE_TAGS = new Set([
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  'a',
  'code',
  'small',
  'sub',
  'sup',
  'font',
  'label',
  'br',
]);

function isRichInlineNode(node: WxRichTextNode): boolean {
  if (node.type === 'text') return true;
  const tag = (node.name || 'div').toLowerCase();
  if (!RICH_INLINE_TAGS.has(tag)) return false;
  return (node.children ?? []).every(isRichInlineNode);
}

function renderRichNode(
  node: WxRichTextNode,
  key: string,
  inheritedTextStyle?: StyleProp<TextStyle>,
  insideText = false,
): ReactNode {
  if (node.type === 'text') {
    const text = decodeBasicHtmlEntities(node.text ?? '');
    if (insideText) return text;
    return (
      <Text key={key} style={inheritedTextStyle}>
        {text}
      </Text>
    );
  }

  const tag = (node.name || 'div').toLowerCase();
  if (tag === 'br') {
    return insideText ? '\\n' : <Text key={key}>{'\\n'}</Text>;
  }
  if (tag === 'img' && node.attrs?.src) {
    if (insideText) return null;
    const imgStyle: ImageStyle = { width: 120, height: 120, resizeMode: 'contain' };
    return <Image key={key} source={{ uri: node.attrs.src }} style={imgStyle} />;
  }

  let nextTextStyle: StyleProp<TextStyle> = inheritedTextStyle;
  if (tag === 'strong' || tag === 'b') {
    nextTextStyle = [inheritedTextStyle, controlsStyles.richBold];
  } else if (tag === 'em' || tag === 'i') {
    nextTextStyle = [inheritedTextStyle, controlsStyles.richItalic];
  } else if (tag === 'h1') {
    nextTextStyle = [inheritedTextStyle, controlsStyles.richH1];
  } else if (tag === 'h2') {
    nextTextStyle = [inheritedTextStyle, controlsStyles.richH2];
  } else if (tag === 'a') {
    nextTextStyle = [inheritedTextStyle, controlsStyles.richLink];
  }

  const rawChildren = node.children ?? [];
  if (insideText) {
    return (
      <Text key={key} style={nextTextStyle}>
        {rawChildren.map((child, idx) => renderRichNode(child, \`\${key}_\${idx}\`, nextTextStyle, true))}
      </Text>
    );
  }

  if (RICH_INLINE_TAGS.has(tag) && rawChildren.every(isRichInlineNode)) {
    return (
      <Text key={key} style={nextTextStyle}>
        {rawChildren.map((child, idx) => renderRichNode(child, \`\${key}_\${idx}\`, nextTextStyle, true))}
      </Text>
    );
  }

  const grouped: ReactNode[] = [];
  let inlineRun: WxRichTextNode[] = [];
  const flushInline = (suffix: number) => {
    if (inlineRun.length === 0) return;
    const run = inlineRun;
    inlineRun = [];
    grouped.push(
      <Text key={\`\${key}_run_\${suffix}\`} style={nextTextStyle}>
        {run.map((child, idx) => renderRichNode(child, \`\${key}_r\${suffix}_\${idx}\`, nextTextStyle, true))}
      </Text>,
    );
  };
  rawChildren.forEach((child, idx) => {
    if (isRichInlineNode(child)) {
      inlineRun.push(child);
    } else {
      flushInline(idx);
      grouped.push(renderRichNode(child, \`\${key}_\${idx}\`, nextTextStyle, false));
    }
  });
  flushInline(rawChildren.length);

  return (
    <View key={key} style={tag === 'p' ? controlsStyles.richParagraph : undefined}>
      {grouped}
    </View>
  );
}

export interface WxRichTextProps {
  nativeID?: string;
  nodes?: WxRichTextNode[] | string;
  style?: StyleProp<ViewStyle>;
}

export function WxRichText({ nativeID, nodes = [], style }: WxRichTextProps) {
  const normalized: WxRichTextNode[] =
    typeof nodes === 'string'
      ? parseSimpleRichHtml(nodes)
      : Array.isArray(nodes)
        ? nodes
        : [];
  return (
    <View nativeID={nativeID} style={style}>
      {normalized.map((n, idx) => renderRichNode(n, \`rt_\${idx}\`))}
    </View>
  );
}

export interface WxScrollViewProps extends ScrollViewProps {
  refresherEnabled?: boolean;
  refresherTriggered?: boolean;
  lowerThreshold?: number | string;
  onRefresherRefresh?: () => void;
  onScrollToLower?: () => void;
}

export function WxScrollView({
  refresherEnabled = false,
  refresherTriggered = false,
  lowerThreshold = 50,
  onRefresherRefresh,
  onScrollToLower,
  onScroll,
  horizontal,
  children,
  ...rest
}: WxScrollViewProps) {
  const lowerTriggeredRef = useRef(false);
  const parsedThreshold = Number(lowerThreshold);
  const threshold = Number.isFinite(parsedThreshold) ? parsedThreshold : 50;

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onScroll?.(event);
    if (!onScrollToLower) return;
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const offset = horizontal ? contentOffset.x : contentOffset.y;
    const visible = horizontal ? layoutMeasurement.width : layoutMeasurement.height;
    const total = horizontal ? contentSize.width : contentSize.height;
    const nearEnd = total > 0 && offset + visible >= total - threshold;
    if (nearEnd && !lowerTriggeredRef.current) {
      lowerTriggeredRef.current = true;
      onScrollToLower();
    } else if (!nearEnd) {
      lowerTriggeredRef.current = false;
    }
  };

  return (
    <ScrollView
      {...rest}
      horizontal={horizontal}
      onScroll={onScroll || onScrollToLower ? handleScroll : undefined}
      scrollEventThrottle={onScrollToLower ? 16 : rest.scrollEventThrottle}
      refreshControl={
        refresherEnabled ? (
          <RefreshControl
            refreshing={Boolean(refresherTriggered)}
            onRefresh={onRefresherRefresh}
          />
        ) : (
          rest.refreshControl
        )
      }
    >
      {children}
    </ScrollView>
  );
}

export interface WxSwiperProps extends Omit<ScrollViewProps, 'onMomentumScrollEnd'> {
  current?: number | string;
  onChange?: (detail: { current: number }) => void;
}

function flattenSwiperChildren(children: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  Children.forEach(children, (child) => {
    if (child === null || child === undefined || typeof child === 'boolean') return;
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
      out.push(...flattenSwiperChildren(child.props.children));
    } else {
      out.push(child);
    }
  });
  return out;
}

export function WxSwiper({
  current = 0,
  onChange,
  onLayout,
  contentContainerStyle,
  children,
  ...rest
}: WxSwiperProps) {
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const windowWidth = useWindowDimensions().width;
  const slideWidth = size.width > 0 ? size.width : windowWidth;
  const lastIndexRef = useRef(Number(current) || 0);
  const prevCurrentPropRef = useRef(current);

  useEffect(() => {
    if (Object.is(prevCurrentPropRef.current, current)) return;
    prevCurrentPropRef.current = current;
    const idx = Math.max(0, Math.floor(Number(current) || 0));
    if (size.width > 0 && idx !== lastIndexRef.current) {
      lastIndexRef.current = idx;
      scrollRef.current?.scrollTo({ x: idx * size.width, y: 0, animated: true });
    }
  }, [current, size.width]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextW = event.nativeEvent.layout.width;
    const nextH = event.nativeEvent.layout.height;
    if ((nextW > 0 && nextW !== size.width) || (nextH > 0 && nextH !== size.height)) {
      const nextWidth = nextW > 0 ? nextW : size.width;
      const nextHeight = nextH > 0 ? nextH : size.height;
      setSize({ width: nextWidth, height: nextHeight });
      const idx = lastIndexRef.current;
      if (idx > 0 && nextWidth > 0) {
        requestAnimationFrame(() => {
          scrollRef.current?.scrollTo({ x: idx * nextWidth, y: 0, animated: false });
        });
      }
    }
    onLayout?.(event);
  };

  const slideStyle =
    size.height > 0
      ? { width: slideWidth, height: size.height }
      : { width: slideWidth, height: '100%' as const };

  const slides = flattenSwiperChildren(children).map((child, idx) => {
    const content = isValidElement<{ style?: StyleProp<ViewStyle> }>(child)
      ? cloneElement(child as ReactElement<{ style?: StyleProp<ViewStyle> }>, {
          style: [{ width: '100%', height: '100%' }, child.props.style],
        })
      : child;
    return (
      <View key={idx} style={slideStyle}>
        {content}
      </View>
    );
  });

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      pagingEnabled
      showsHorizontalScrollIndicator={false}
      {...rest}
      contentContainerStyle={[
        size.height > 0 ? { height: size.height } : { height: '100%' },
        contentContainerStyle,
      ]}
      onLayout={handleLayout}
      onMomentumScrollEnd={(event) => {
        if (slideWidth <= 0) return;
        const idx = Math.max(0, Math.round(event.nativeEvent.contentOffset.x / slideWidth));
        if (idx !== lastIndexRef.current) {
          lastIndexRef.current = idx;
          onChange?.({ current: idx });
        }
      }}
    >
      {slides}
    </ScrollView>
  );
}

export interface WxImageProps extends Omit<ImageProps, 'resizeMode'> {
  mode?: string;
}

const WX_IMAGE_RESIZE_MAP: Record<string, ImageProps['resizeMode']> = {
  scaleToFill: 'stretch',
  aspectFit: 'contain',
  aspectFill: 'cover',
  center: 'center',
  widthFix: 'cover',
  heightFix: 'cover',
};

export function WxImage({ mode = 'scaleToFill', source, style, onLoad, ...rest }: WxImageProps) {
  const isWidthFix = mode === 'widthFix';
  const isHeightFix = mode === 'heightFix';
  const [aspectRatio, setAspectRatio] = useState<number | undefined>(undefined);
  const uri =
    source && typeof source === 'object' && !Array.isArray(source) && 'uri' in source
      ? typeof source.uri === 'string'
        ? source.uri
        : undefined
      : undefined;

  useEffect(() => {
    if ((!isWidthFix && !isHeightFix) || !uri) return;
    let cancelled = false;
    Image.getSize(
      uri,
      (w, h) => {
        if (!cancelled && w > 0 && h > 0) setAspectRatio(w / h);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [isWidthFix, isHeightFix, uri]);

  const handleLoad = (e: Parameters<NonNullable<ImageProps['onLoad']>>[0]) => {
    const src = (e as { nativeEvent?: { source?: { width?: number; height?: number } } })
      ?.nativeEvent?.source;
    if ((isWidthFix || isHeightFix) && src && (src.width ?? 0) > 0 && (src.height ?? 0) > 0) {
      setAspectRatio(src.width! / src.height!);
    }
    onLoad?.(e);
  };

  const modeStyle: ImageStyle | undefined = isWidthFix
    ? { height: undefined, aspectRatio: aspectRatio ?? 1 }
    : isHeightFix
      ? { width: undefined, aspectRatio: aspectRatio ?? 1 }
      : undefined;

  return (
    <Image
      {...rest}
      source={source}
      resizeMode={WX_IMAGE_RESIZE_MAP[mode] ?? 'cover'}
      style={[style, modeStyle]}
      onLoad={handleLoad}
    />
  );
}

interface WxFormCtx {
  setField(name: string, value: unknown): void;
  submit(): void;
  reset(): void;
}

const FormContext = createContext<WxFormCtx | null>(null);

export function useWxFormContext(): WxFormCtx | null {
  return useContext(FormContext);
}

export interface WxFormProps {
  nativeID?: string;
  onSubmit?: (detail: { value: Record<string, unknown> }) => void;
  onReset?: () => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxForm({ nativeID, onSubmit, onReset, style, children }: WxFormProps) {
  const valuesRef = useRef<Record<string, unknown>>({});
  const onSubmitRef = useRef(onSubmit);
  const onResetRef = useRef(onReset);
  onSubmitRef.current = onSubmit;
  onResetRef.current = onReset;

  const ctxRef = useRef<WxFormCtx>({
    setField(name, value) {
      valuesRef.current[name] = value;
    },
    submit() {
      onSubmitRef.current?.({ value: { ...valuesRef.current } });
    },
    reset() {
      valuesRef.current = {};
      onResetRef.current?.();
    },
  });

  return (
    <FormContext.Provider value={ctxRef.current}>
      <View nativeID={nativeID} style={style}>
        {children}
      </View>
    </FormContext.Provider>
  );
}

export interface WxFormButtonProps extends PressableProps {
  formType?: 'submit' | 'reset' | string;
  loading?: boolean;
  children?: ReactNode;
}

export function WxFormButton({
  formType,
  loading = false,
  onPress,
  children,
  ...rest
}: WxFormButtonProps) {
  const form = useContext(FormContext);
  return (
    <Pressable
      {...rest}
      onPress={(e) => {
        onPress?.(e);
        if (formType === 'submit') form?.submit();
        else if (formType === 'reset') form?.reset();
      }}
    >
      {loading ? <ActivityIndicator size="small" style={controlsStyles.btnSpinner} /> : null}
      {children}
    </Pressable>
  );
}

export interface WxFormTextInputProps extends TextInputProps {
  fieldName?: string;
}

export function WxFormTextInput({
  fieldName,
  value,
  defaultValue,
  onChangeText,
  ...rest
}: WxFormTextInputProps) {
  const form = useContext(FormContext);
  useEffect(() => {
    if (fieldName && (value !== undefined || defaultValue !== undefined)) {
      form?.setField(fieldName, value ?? defaultValue ?? '');
    }
  }, [form, fieldName, value, defaultValue]);

  return (
    <TextInput
      {...rest}
      value={value}
      defaultValue={defaultValue}
      onChangeText={(text) => {
        if (fieldName) form?.setField(fieldName, text);
        onChangeText?.(text);
      }}
    />
  );
}

const controlsStyles = StyleSheet.create({
  progressRow: { flexDirection: 'row', alignItems: 'center' },
  progressTrack: { flex: 1, overflow: 'hidden' },
  progressInfo: { marginLeft: 8, color: '#333333' },
  choiceRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  disabled: { opacity: 0.5 },
  checkboxBox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: '#C9C9C9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkmark: { color: '#FFFFFF', fontSize: 13, fontWeight: '700', lineHeight: 16 },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: '#C9C9C9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioInner: { width: 10, height: 10, borderRadius: 5 },
  richParagraph: { marginBottom: 6 },
  richBold: { fontWeight: '700' },
  richItalic: { fontStyle: 'italic' },
  richH1: { fontSize: 22, fontWeight: '700' },
  richH2: { fontSize: 18, fontWeight: '700' },
  richLink: { color: '#1677FF', textDecorationLine: 'underline' },
  btnSpinner: { marginRight: 6 },
});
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
  let timeoutAborted = false;
  let manualAborted = false;
  const timer = setTimeout(() => {
    timeoutAborted = true;
    controller.abort();
  }, timeoutMs);

  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(options.header ?? {}) };
  const contentTypeKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
  const contentType = contentTypeKey ? String(headers[contentTypeKey] ?? '').toLowerCase() : '';
  let url = options.url;
  let body: string | undefined;

  const appendQuery = (rawUrl: string, qs: string): string => {
    if (!qs) return rawUrl;
    const hashIdx = rawUrl.indexOf('#');
    const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
    return base + (base.includes('?') ? '&' : '?') + qs + hash;
  };

  if (options.data !== undefined) {
    if (method === 'GET' || method === 'HEAD') {
      if (typeof options.data === 'string') {
        url = appendQuery(url, options.data.replace(/^\\?/, ''));
      } else if (typeof options.data === 'object' && options.data !== null) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(options.data as Record<string, unknown>)) {
          if (v !== undefined && v !== null) params.append(k, String(v));
        }
        url = appendQuery(url, params.toString());
      }
    } else if (typeof options.data === 'string') {
      body = options.data;
    } else if (contentType.includes('application/x-www-form-urlencoded') && options.data && typeof options.data === 'object') {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options.data as Record<string, unknown>)) {
        if (v !== undefined && v !== null) params.append(k, String(v));
      }
      body = params.toString();
    } else {
      if (!contentTypeKey) {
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
      const text = await response.text();
      clearTimeout(timer);
      let parsed: unknown = text;
      if ((options.dataType ?? 'json') === 'json') {
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        } else {
          parsed = '';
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
      const reason = timeoutAborted
        ? 'request:fail timeout'
        : manualAborted
          ? 'request:fail abort'
          : \`request:fail \${err instanceof Error ? err.message : String(err)}\`;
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
      manualAborted = true;
      clearTimeout(timer);
      controller.abort();
    },
  };
}
`;

const ADAPTER_STORAGE_TS = `import Storage from 'expo-sqlite/kv-store';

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
    await Storage.setItem(options.key, JSON.stringify(options.data) ?? 'null');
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
    const raw = await Storage.getItem(options.key);
    if (raw === null) {
      failErr = { errMsg: 'getStorage:fail data not found' };
    } else {
      try {
        result = { data: JSON.parse(raw) as T };
      } catch {
        result = { data: raw as unknown as T };
      }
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
    await Storage.removeItem(options.key);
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

export function wxGetStorageSync(key: string): any {
  const raw = Storage.getItemSync(key);
  if (raw === null) return '';
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function wxSetStorageSync(key: string, data: unknown): void {
  const serialized = JSON.stringify(data) ?? 'null';
  Storage.setItemSync(key, serialized);
}

export function wxRemoveStorageSync(key: string): void {
  Storage.removeItemSync(key);
}
`;

const ADAPTER_CLIPBOARD_TS = `import * as Clipboard from 'expo-clipboard';

export function wxSetClipboardData(options: {
  data: string;
  success?: () => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      await Clipboard.setStringAsync(String(options.data ?? ''));
      options.success?.();
    } catch (err) {
      options.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options.complete?.();
    }
  })();
}

export function wxGetClipboardData(options?: {
  success?: (res: { data: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      const data = await Clipboard.getStringAsync();
      options?.success?.({ data });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}
`;

const ADAPTER_LOCATION_TS = `import * as Location from 'expo-location';

export function wxGetLocation(options?: {
  type?: 'wgs84' | 'gcj02';
  success?: (res: {
    latitude: number;
    longitude: number;
    speed: number;
    accuracy: number;
    altitude: number;
  }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        options?.fail?.({ errMsg: 'getLocation:fail auth deny' });
        return;
      }
      const pos = await Location.getCurrentPositionAsync({});
      options?.success?.({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        speed: pos.coords.speed ?? 0,
        accuracy: pos.coords.accuracy ?? 0,
        altitude: pos.coords.altitude ?? 0,
      });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}
`;

const ADAPTER_MEDIA_TS = `import * as ImagePicker from 'expo-image-picker';

async function ensureMediaPermission(
  apiName: string,
  fail?: (err: { errMsg: string }) => void,
): Promise<boolean> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) {
    fail?.({ errMsg: \`\${apiName}:fail auth deny\` });
    return false;
  }
  return true;
}

export function wxChooseImage(options?: {
  count?: number;
  success?: (res: { tempFilePaths: string[]; tempFiles: Array<{ path: string; size: number }> }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      if (!(await ensureMediaPermission('chooseImage', options?.fail))) return;
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: (options?.count ?? 1) > 1,
        selectionLimit: options?.count ?? 1,
      });
      if (res.canceled) {
        options?.fail?.({ errMsg: 'chooseImage:fail cancel' });
        return;
      }
      const tempFilePaths = res.assets.map((a) => a.uri);
      const tempFiles = res.assets.map((a) => ({ path: a.uri, size: a.fileSize ?? 0 }));
      options?.success?.({ tempFilePaths, tempFiles });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}

export function wxChooseMedia(options?: {
  count?: number;
  mediaType?: Array<'image' | 'video' | 'mix'>;
  success?: (res: { tempFiles: Array<{ tempFilePath: string; size: number; fileType: string }> }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      if (!(await ensureMediaPermission('chooseMedia', options?.fail))) return;
      const wantsVideo = options?.mediaType?.includes('video') || options?.mediaType?.includes('mix');
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: wantsVideo ? ['images', 'videos'] : ['images'],
        allowsMultipleSelection: (options?.count ?? 1) > 1,
        selectionLimit: options?.count ?? 1,
      });
      if (res.canceled) {
        options?.fail?.({ errMsg: 'chooseMedia:fail cancel' });
        return;
      }
      const tempFiles = res.assets.map((a) => ({
        tempFilePath: a.uri,
        size: a.fileSize ?? 0,
        fileType: a.type === 'video' ? 'video' : 'image',
      }));
      options?.success?.({ tempFiles });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}

export function wxChooseVideo(options?: {
  sourceType?: Array<'album' | 'camera'>;
  maxDuration?: number;
  compressed?: boolean;
  success?: (res: {
    tempFilePath: string;
    duration: number;
    size: number;
    height: number;
    width: number;
  }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      const cameraOnly =
        options?.sourceType?.length === 1 && options.sourceType[0] === 'camera';
      if (cameraOnly) {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          options?.fail?.({ errMsg: 'chooseVideo:fail auth deny' });
          return;
        }
      } else if (!(await ensureMediaPermission('chooseVideo', options?.fail))) {
        return;
      }
      const launch = cameraOnly
        ? ImagePicker.launchCameraAsync
        : ImagePicker.launchImageLibraryAsync;
      const res = await launch({
        mediaTypes: ['videos'],
        videoMaxDuration: options?.maxDuration,
        videoExportPreset:
          options?.compressed === false
            ? ImagePicker.VideoExportPreset.Passthrough
            : ImagePicker.VideoExportPreset.MediumQuality,
      });
      if (res.canceled || !res.assets[0]) {
        options?.fail?.({ errMsg: 'chooseVideo:fail cancel' });
        return;
      }
      const asset = res.assets[0];
      options?.success?.({
        tempFilePath: asset.uri,
        duration: Math.round((asset.duration ?? 0) / 1000),
        size: asset.fileSize ?? 0,
        height: asset.height ?? 0,
        width: asset.width ?? 0,
      });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}
`;

const ADAPTER_MEDIA_SAVE_TS = `import * as MediaLibrary from 'expo-media-library';
import * as FS from 'expo-file-system/legacy';

export function wxSaveImageToPhotosAlbum(options: {
  filePath: string;
  success?: (res: { errMsg: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      const perm = await MediaLibrary.requestPermissionsAsync(true);
      if (!perm.granted) {
        options.fail?.({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' });
        return;
      }
      let localUri = options.filePath;
      if (/^https?:\\/\\//i.test(localUri)) {
        const cacheDir = (FS.cacheDirectory ?? '').replace(/\\/$/, '');
        const dest = \`\${cacheDir}/save-img-\${Date.now()}.jpg\`;
        const dl = await FS.downloadAsync(localUri, dest);
        localUri = dl.uri;
      }
      await MediaLibrary.saveToLibraryAsync(localUri);
      options.success?.({ errMsg: 'saveImageToPhotosAlbum:ok' });
    } catch (err) {
      options.fail?.({
        errMsg: \`saveImageToPhotosAlbum:fail \${err instanceof Error ? err.message : String(err)}\`,
      });
    } finally {
      options.complete?.();
    }
  })();
}
`;

const ADAPTER_AUDIO_TS = `import { createAudioPlayer, type AudioPlayer, type AudioStatus } from 'expo-audio';

type Listener<T = void> = (arg: T) => void;

export interface WxInnerAudioContext {
  src: string;
  autoplay: boolean;
  loop: boolean;
  volume: number;
  obeyMuteSwitch: boolean;
  readonly duration: number;
  readonly currentTime: number;
  readonly paused: boolean;
  play(): void;
  pause(): void;
  stop(): void;
  seek(position: number): void;
  destroy(): void;
  onPlay(cb: Listener): void;
  offPlay(cb: Listener): void;
  onPause(cb: Listener): void;
  offPause(cb: Listener): void;
  onStop(cb: Listener): void;
  offStop(cb: Listener): void;
  onEnded(cb: Listener): void;
  offEnded(cb: Listener): void;
  onTimeUpdate(cb: Listener): void;
  offTimeUpdate(cb: Listener): void;
  onError(cb: Listener<{ errCode: number; errMsg: string }>): void;
  offError(cb: Listener<{ errCode: number; errMsg: string }>): void;
}

export function wxCreateInnerAudioContext(): WxInnerAudioContext {
  let player: AudioPlayer | null = createAudioPlayer(null);
  let currentSrc = '';
  let autoPlay = false;
  let loopFlag = false;
  let vol = 1;
  let obeyMute = true;
  let destroyed = false;
  let lastPlaying = false;

  const playListeners = new Set<Listener>();
  const pauseListeners = new Set<Listener>();
  const stopListeners = new Set<Listener>();
  const endedListeners = new Set<Listener>();
  const timeListeners = new Set<Listener>();
  const errorListeners = new Set<Listener<{ errCode: number; errMsg: string }>>();

  const emit = <T,>(set: Set<Listener<T>>, arg: T) => {
    for (const cb of [...set]) {
      try {
        cb(arg);
      } catch {
        // isolate listener error
      }
    }
  };

  const sub = player.addListener('playbackStatusUpdate', (status: AudioStatus) => {
    if (destroyed) return;
    if (status.playing && !lastPlaying) emit(playListeners, undefined);
    else if (!status.playing && lastPlaying && !status.didJustFinish) emit(pauseListeners, undefined);
    lastPlaying = status.playing;
    if (status.playing) emit(timeListeners, undefined);
    if (status.didJustFinish) emit(endedListeners, undefined);
  });

  const ctx: WxInnerAudioContext = {
    get src() {
      return currentSrc;
    },
    set src(value: string) {
      currentSrc = value ?? '';
      if (destroyed || !player) return;
      try {
        if (currentSrc) {
          player.replace(currentSrc);
          if (autoPlay) player.play();
        }
      } catch (err) {
        emit(errorListeners, {
          errCode: -1,
          errMsg: err instanceof Error ? err.message : String(err),
        });
      }
    },
    get autoplay() {
      return autoPlay;
    },
    set autoplay(value: boolean) {
      autoPlay = Boolean(value);
    },
    get loop() {
      return loopFlag;
    },
    set loop(value: boolean) {
      loopFlag = Boolean(value);
      if (player && !destroyed) player.loop = loopFlag;
    },
    get volume() {
      return vol;
    },
    set volume(value: number) {
      vol = Math.max(0, Math.min(1, Number(value) || 0));
      if (player && !destroyed) player.volume = vol;
    },
    get obeyMuteSwitch() {
      return obeyMute;
    },
    set obeyMuteSwitch(value: boolean) {
      obeyMute = Boolean(value);
    },
    get duration() {
      return player && !destroyed ? player.duration : 0;
    },
    get currentTime() {
      return player && !destroyed ? player.currentTime : 0;
    },
    get paused() {
      return player && !destroyed ? !player.playing : true;
    },
    play() {
      if (player && !destroyed) player.play();
    },
    pause() {
      if (player && !destroyed) player.pause();
    },
    stop() {
      if (!player || destroyed) return;
      player.pause();
      void player.seekTo(0).catch(() => {});
      emit(stopListeners, undefined);
    },
    seek(position: number) {
      if (player && !destroyed) {
        void player.seekTo(Math.max(0, Number(position) || 0)).catch(() => {});
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sub.remove();
      try {
        player?.remove();
      } catch {
        // ignore cleanup error
      }
      player = null;
    },
    onPlay: (cb) => void playListeners.add(cb),
    offPlay: (cb) => void playListeners.delete(cb),
    onPause: (cb) => void pauseListeners.add(cb),
    offPause: (cb) => void pauseListeners.delete(cb),
    onStop: (cb) => void stopListeners.add(cb),
    offStop: (cb) => void stopListeners.delete(cb),
    onEnded: (cb) => void endedListeners.add(cb),
    offEnded: (cb) => void endedListeners.delete(cb),
    onTimeUpdate: (cb) => void timeListeners.add(cb),
    offTimeUpdate: (cb) => void timeListeners.delete(cb),
    onError: (cb) => void errorListeners.add(cb),
    offError: (cb) => void errorListeners.delete(cb),
  };
  return ctx;
}
`;

const ADAPTER_NETWORK_TS = `import NetInfo from '@react-native-community/netinfo';

export function wxGetNetworkType(options?: {
  success?: (res: { networkType: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      const state = await NetInfo.fetch();
      const networkType = !state.isConnected ? 'none' : state.type === 'wifi' ? 'wifi' : state.type;
      options?.success?.({ networkType });
    } catch (err) {
      options?.fail?.({ errMsg: err instanceof Error ? err.message : String(err) });
    } finally {
      options?.complete?.();
    }
  })();
}

export function wxOnNetworkStatusChange(
  callback: (res: { isConnected: boolean; networkType: string }) => void,
): () => void {
  return NetInfo.addEventListener((state) => {
    const isConnected = Boolean(state.isConnected);
    const networkType = !isConnected ? 'none' : state.type === 'wifi' ? 'wifi' : state.type;
    callback({ isConnected, networkType });
  });
}
`;

const SLIDER_TSX = `import type { StyleProp, ViewStyle } from 'react-native';
import Slider from '@react-native-community/slider';

export interface WxSliderProps {
  nativeID?: string;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  value?: number | string | Array<number | string>;
  disabled?: boolean;
  activeColor?: string;
  backgroundColor?: string;
  onChange?: (value: number) => void;
  onChanging?: (value: number) => void;
  style?: StyleProp<ViewStyle>;
}

export function WxSlider({
  nativeID,
  min = 0,
  max = 100,
  step = 1,
  value = 0,
  disabled = false,
  activeColor = '#1AAD19',
  backgroundColor = '#E9E9E9',
  onChange,
  onChanging,
  style,
}: WxSliderProps) {
  const minVal = Number.isFinite(Number(min)) ? Number(min) : 0;
  const maxVal = Number.isFinite(Number(max)) ? Number(max) : 100;
  const stepVal = Number.isFinite(Number(step)) && Number(step) > 0 ? Number(step) : 1;
  const currentVal = Number.isFinite(Number(value)) ? Number(value) : 0;
  return (
    <Slider
      nativeID={nativeID}
      minimumValue={minVal}
      maximumValue={maxVal}
      step={stepVal}
      value={currentVal}
      disabled={disabled}
      minimumTrackTintColor={activeColor}
      maximumTrackTintColor={backgroundColor}
      onSlidingComplete={onChange}
      onValueChange={onChanging}
      style={style}
    />
  );
}
`;

const PICKER_TSX = `import type { ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Picker } from '@react-native-picker/picker';

export interface WxPickerProps {
  nativeID?: string;
  range?: Array<string | Record<string, unknown>>;
  rangeKey?: string;
  value?: number | string | Array<number | string>;
  disabled?: boolean;
  onChange?: (index: number) => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function WxPicker({
  nativeID,
  range = [],
  rangeKey,
  value = 0,
  disabled = false,
  onChange,
  style,
  children,
}: WxPickerProps) {
  const selectedIndex = Number(value) || 0;
  const items = Array.isArray(range) ? range : [];
  return (
    <View style={style}>
      {children}
      <Picker
        testID={nativeID}
        enabled={!disabled}
        selectedValue={selectedIndex}
        onValueChange={(_itemValue: unknown, idx: number) => onChange?.(idx)}
      >
        {items.map((item, idx) => {
          const label =
            typeof item === 'string'
              ? item
              : rangeKey && item && typeof item === 'object'
                ? String(item[rangeKey] ?? '')
                : String(item ?? '');
          return <Picker.Item key={String(idx)} label={label} value={idx} />;
        })}
      </Picker>
    </View>
  );
}

export function WxPickerView({
  nativeID,
  style,
  children,
}: {
  nativeID?: string;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}) {
  return (
    <View nativeID={nativeID} style={style}>
      {children}
    </View>
  );
}

export function WxPickerViewColumn({
  nativeID,
  style,
  children,
}: {
  nativeID?: string;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}) {
  return (
    <View nativeID={nativeID} style={style}>
      {children}
    </View>
  );
}
`;

const ADAPTER_UI_TS = `import { ActionSheetIOS, Alert, Platform } from 'react-native';

export interface ToastProvider {
  showToast(options: { title: string; duration?: number; icon?: string; mask?: boolean }): void;
  hideToast(): void;
  showLoading(options: { title?: string; mask?: boolean }): void;
  hideLoading(): void;
}

export interface UiHostState {
  toast: { title: string; icon?: string; mask?: boolean } | null;
  loading: { title: string; mask?: boolean } | null;
  actionSheet: {
    itemList: string[];
    itemColor: string;
    alertText?: string;
  } | null;
  preview: {
    urls: string[];
    currentIndex: number;
  } | null;
}

let customUiProvider: ToastProvider | null = null;
let uiHostState: UiHostState = {
  toast: null,
  loading: null,
  actionSheet: null,
  preview: null,
};
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let activeSheetHandlers: {
  resolve: (tapIndex: number) => void;
  cancel: () => void;
} | null = null;
const uiHostListeners = new Set<(state: UiHostState) => void>();

function notifyUiHost(): void {
  const snapshot = { ...uiHostState };
  for (const listener of uiHostListeners) {
    listener(snapshot);
  }
}

export function subscribeUiHost(listener: (state: UiHostState) => void): () => void {
  uiHostListeners.add(listener);
  listener({ ...uiHostState });
  return () => {
    uiHostListeners.delete(listener);
  };
}

export function resolveUiActionSheet(tapIndex: number | null): void {
  const handlers = activeSheetHandlers;
  activeSheetHandlers = null;
  uiHostState = { ...uiHostState, actionSheet: null };
  notifyUiHost();
  if (!handlers) return;
  if (tapIndex === null || tapIndex < 0) handlers.cancel();
  else handlers.resolve(tapIndex);
}

export function closeUiPreviewImage(): void {
  if (!uiHostState.preview) return;
  uiHostState = { ...uiHostState, preview: null };
  notifyUiHost();
}

export function configureUiProvider(provider: ToastProvider): void {
  customUiProvider = provider;
}

export function wxShowToast(options: {
  title: string;
  icon?: 'success' | 'error' | 'loading' | 'none';
  duration?: number;
  mask?: boolean;
  success?: () => void;
  complete?: () => void;
}): void {
  try {
    if (customUiProvider) {
      customUiProvider.showToast(options);
    } else {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      uiHostState = {
        ...uiHostState,
        loading: null,
        toast: { title: options.title, icon: options.icon, mask: Boolean(options.mask) },
      };
      notifyUiHost();
      const duration = options.duration ?? 1500;
      if (duration > 0) {
        toastTimer = setTimeout(() => {
          toastTimer = null;
          uiHostState = { ...uiHostState, toast: null };
          notifyUiHost();
        }, duration);
      }
      if (uiHostListeners.size === 0) {
        console.info('[Toast]', options.title);
      }
    }
    options.success?.();
  } finally {
    options.complete?.();
  }
}

export function wxHideToast(options?: { success?: () => void; complete?: () => void }): void {
  try {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    customUiProvider?.hideToast();
    if (uiHostState.toast) {
      uiHostState = { ...uiHostState, toast: null };
      notifyUiHost();
    }
    options?.success?.();
  } finally {
    options?.complete?.();
  }
}

export function wxShowLoading(options: {
  title?: string;
  mask?: boolean;
  success?: () => void;
  complete?: () => void;
}): void {
  try {
    if (customUiProvider) {
      customUiProvider.showLoading(options);
    } else {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      uiHostState = {
        ...uiHostState,
        toast: null,
        loading: { title: options.title ?? '', mask: Boolean(options.mask) },
      };
      notifyUiHost();
      if (uiHostListeners.size === 0) {
        console.info('[Loading]', options.title ?? '');
      }
    }
    options.success?.();
  } finally {
    options.complete?.();
  }
}

export function wxHideLoading(options?: { success?: () => void; complete?: () => void }): void {
  try {
    customUiProvider?.hideLoading();
    if (uiHostState.loading) {
      uiHostState = { ...uiHostState, loading: null };
      notifyUiHost();
    }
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
  confirmColor?: string;
  cancelColor?: string;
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

export function wxShowActionSheet(options: {
  itemList: string[];
  itemColor?: string;
  alertText?: string;
  success?: (res: { tapIndex: number; errMsg: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}): void {
  const items = Array.isArray(options.itemList) ? options.itemList : [];
  const finishTap = (tapIndex: number) => {
    const res = { tapIndex, errMsg: 'showActionSheet:ok' };
    try {
      options.success?.(res);
    } finally {
      options.complete?.(res);
    }
  };
  const finishCancel = () => {
    const err = { errMsg: 'showActionSheet:fail cancel' };
    try {
      options.fail?.(err);
    } finally {
      options.complete?.(err);
    }
  };

  const prevHandlers = activeSheetHandlers;
  if (uiHostListeners.size > 0) {
    if (prevHandlers) prevHandlers.cancel();
    activeSheetHandlers = { resolve: finishTap, cancel: finishCancel };
    uiHostState = {
      ...uiHostState,
      actionSheet: {
        itemList: items,
        itemColor: options.itemColor ?? '#111111',
        ...(options.alertText ? { alertText: options.alertText } : {}),
      },
    };
    notifyUiHost();
    return;
  }

  if (Platform.OS === 'ios') {
    const cancelButtonIndex = items.length;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [...items, '取消'],
        cancelButtonIndex,
        ...(options.alertText ? { message: options.alertText } : {}),
      },
      (idx) => {
        if (idx === cancelButtonIndex) finishCancel();
        else finishTap(idx);
      },
    );
    return;
  }

  Alert.alert(
    options.alertText ?? '',
    '',
    [
      ...items.map((text, idx) => ({ text, onPress: () => finishTap(idx) })),
      { text: '取消', style: 'cancel' as const, onPress: finishCancel },
    ],
    { cancelable: true, onDismiss: finishCancel },
  );
}

export function wxPreviewImage(options: {
  urls: string[];
  current?: string;
  success?: (res: { errMsg: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}): void {
  const urls = Array.isArray(options.urls) ? options.urls.filter(Boolean) : [];
  if (urls.length === 0) {
    const err = { errMsg: 'previewImage:fail invalid urls' };
    try {
      options.fail?.(err);
    } finally {
      options.complete?.(err);
    }
    return;
  }
  const idx = options.current ? urls.indexOf(options.current) : 0;
  uiHostState = {
    ...uiHostState,
    preview: {
      urls,
      currentIndex: idx >= 0 ? idx : 0,
    },
  };
  notifyUiHost();
  const res = { errMsg: 'previewImage:ok' };
  try {
    options.success?.(res);
  } finally {
    options.complete?.(res);
  }
}
`;

const COMPONENTS_UI_HOST_TSX = `import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  closeUiPreviewImage,
  resolveUiActionSheet,
  subscribeUiHost,
  type UiHostState,
} from '../adapters/ui';

export function WxUiHost() {
  const [state, setState] = useState<UiHostState>({
    toast: null,
    loading: null,
    actionSheet: null,
    preview: null,
  });
  const [previewIdx, setPreviewIdx] = useState(0);

  useEffect(() => subscribeUiHost(setState), []);

  useEffect(() => {
    if (state.preview) setPreviewIdx(state.preview.currentIndex);
  }, [state.preview]);

  const winWidth = Dimensions.get('window').width || 375;

  return (
    <>
      {state.toast ? (
        <View
          pointerEvents={state.toast.mask ? 'auto' : 'none'}
          style={hostStyles.overlayCenter}
        >
          <View style={hostStyles.hudBox}>
            <Text style={hostStyles.hudText}>{state.toast.title}</Text>
          </View>
        </View>
      ) : null}

      {state.loading ? (
        <View
          pointerEvents={state.loading.mask ? 'auto' : 'none'}
          style={hostStyles.overlayCenter}
        >
          <View style={hostStyles.hudBox}>
            <ActivityIndicator color="#FFFFFF" size="small" />
            {state.loading.title ? (
              <Text style={hostStyles.hudText}>{state.loading.title}</Text>
            ) : null}
          </View>
        </View>
      ) : null}

      <Modal
        visible={Boolean(state.actionSheet)}
        transparent
        animationType="fade"
        onRequestClose={() => resolveUiActionSheet(null)}
      >
        <Pressable style={hostStyles.sheetBackdrop} onPress={() => resolveUiActionSheet(null)}>
          <View style={hostStyles.sheetCard}>
            {state.actionSheet?.alertText ? (
              <View style={hostStyles.sheetHeader}>
                <Text style={hostStyles.sheetHeaderText}>{state.actionSheet.alertText}</Text>
              </View>
            ) : null}
            {(state.actionSheet?.itemList ?? []).map((item, idx) => (
              <Pressable
                key={String(idx)}
                style={hostStyles.sheetItem}
                onPress={() => resolveUiActionSheet(idx)}
              >
                <Text
                  style={[
                    hostStyles.sheetItemText,
                    { color: state.actionSheet?.itemColor ?? '#111111' },
                  ]}
                >
                  {item}
                </Text>
              </Pressable>
            ))}
            <Pressable
              style={[hostStyles.sheetItem, hostStyles.sheetCancel]}
              onPress={() => resolveUiActionSheet(null)}
            >
              <Text style={hostStyles.sheetCancelText}>取消</Text>
            </Pressable>
          </View>
        </Pressable>
      </Modal>

      <Modal
        visible={Boolean(state.preview)}
        transparent={false}
        animationType="fade"
        onRequestClose={closeUiPreviewImage}
      >
        <View style={hostStyles.previewRoot}>
          <FlatList
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            data={state.preview?.urls ?? []}
            initialScrollIndex={state.preview?.currentIndex ?? 0}
            getItemLayout={(_d, index) => ({
              length: winWidth,
              offset: winWidth * index,
              index,
            })}
            keyExtractor={(uri, idx) => \`\${idx}_\${uri}\`}
            onMomentumScrollEnd={(e) => {
              const next = Math.round(e.nativeEvent.contentOffset.x / winWidth);
              setPreviewIdx(next);
            }}
            renderItem={({ item }) => (
              <Pressable
                style={[hostStyles.previewSlide, { width: winWidth }]}
                onPress={closeUiPreviewImage}
              >
                <Image source={{ uri: item }} style={hostStyles.previewImage} resizeMode="contain" />
              </Pressable>
            )}
          />
          <View style={hostStyles.previewHeader}>
            <Text style={hostStyles.previewCounter}>
              {\`\${previewIdx + 1} / \${state.preview?.urls.length ?? 0}\`}
            </Text>
            <Pressable style={hostStyles.previewClose} onPress={closeUiPreviewImage}>
              <Text style={hostStyles.previewCloseText}>关闭</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}

const hostStyles = StyleSheet.create({
  overlayCenter: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9999,
  },
  hudBox: {
    maxWidth: 260,
    backgroundColor: 'rgba(17, 17, 17, 0.85)',
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 12,
    alignItems: 'center',
    gap: 8,
  },
  hudText: {
    color: '#FFFFFF',
    fontSize: 14,
    textAlign: 'center',
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    paddingBottom: 24,
    overflow: 'hidden',
  },
  sheetHeader: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#E5E7EB',
  },
  sheetHeaderText: {
    fontSize: 13,
    color: '#6B7280',
    textAlign: 'center',
  },
  sheetItem: {
    paddingVertical: 15,
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#E5E7EB',
  },
  sheetItemText: {
    fontSize: 16,
  },
  sheetCancel: {
    borderBottomWidth: 0,
    borderTopWidth: 8,
    borderTopColor: '#F3F4F6',
  },
  sheetCancelText: {
    fontSize: 16,
    color: '#6B7280',
  },
  previewRoot: {
    flex: 1,
    backgroundColor: '#000000',
  },
  previewSlide: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    width: '100%',
    height: '100%',
  },
  previewHeader: {
    position: 'absolute',
    top: 48,
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  previewCounter: {
    color: '#FFFFFF',
    fontSize: 14,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  previewClose: {
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
  },
  previewCloseText: {
    color: '#FFFFFF',
    fontSize: 14,
  },
});
`;

const COMPONENTS_VIDEO_TSX = `import { useEffect } from 'react';
import { type StyleProp, type ViewStyle } from 'react-native';
import { useVideoPlayer, VideoView } from 'expo-video';

export interface WxVideoProps {
  nativeID?: string;
  src?: string;
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  controls?: boolean;
  poster?: string;
  objectFit?: 'contain' | 'cover' | 'fill';
  onPlay?: () => void;
  onPause?: () => void;
  onEnded?: () => void;
  onError?: (e: unknown) => void;
  style?: StyleProp<ViewStyle>;
}

export function WxVideo({
  nativeID,
  src,
  autoplay = false,
  loop = false,
  muted = false,
  controls = true,
  objectFit = 'contain',
  onPlay,
  onPause,
  onEnded,
  onError,
  style,
}: WxVideoProps) {
  const player = useVideoPlayer(src || null, (p: any) => {
    p.loop = Boolean(loop);
    p.muted = Boolean(muted);
    if (autoplay && src) p.play();
  });

  useEffect(() => {
    player.loop = Boolean(loop);
    player.muted = Boolean(muted);
  }, [player, loop, muted]);

  useEffect(() => {
    const subPlay = player.addListener('playingChange', (e: any) => {
      if (e.isPlaying) onPlay?.();
      else onPause?.();
    });
    const subEnd = player.addListener('playToEnd', () => {
      onEnded?.();
    });
    const subStatus = player.addListener('statusChange', (e: any) => {
      if (e.status === 'error' && e.error) onError?.(e.error);
    });
    return () => {
      subPlay.remove();
      subEnd.remove();
      subStatus.remove();
    };
  }, [player, onPlay, onPause, onEnded, onError]);

  const contentFit = objectFit === 'cover' ? 'cover' : objectFit === 'fill' ? 'fill' : 'contain';

  return (
    <VideoView
      nativeID={nativeID}
      player={player}
      nativeControls={controls !== false}
      contentFit={contentFit}
      style={style}
    />
  );
}
`;

const COMPONENTS_WEBVIEW_TSX = `import { type StyleProp, type ViewStyle } from 'react-native';
import { WebView } from 'react-native-webview';

export interface WxWebViewProps {
  nativeID?: string;
  src?: string;
  onMessage?: (event: { detail: { data: unknown[] } }) => void;
  onLoad?: (event: unknown) => void;
  onError?: (event: unknown) => void;
  style?: StyleProp<ViewStyle>;
}

export function WxWebView({
  nativeID,
  src,
  onMessage,
  onLoad,
  onError,
  style,
}: WxWebViewProps) {
  return (
    <WebView
      nativeID={nativeID}
      source={src ? { uri: src } : undefined}
      onLoad={onLoad}
      onError={onError}
      onMessage={(e: { nativeEvent: { data: string } }) => {
        if (!onMessage) return;
        let payload: unknown = e.nativeEvent.data;
        try {
          payload = JSON.parse(e.nativeEvent.data);
        } catch {
          // keep raw string
        }
        onMessage({ detail: { data: [payload] } });
      }}
      style={[{ flex: 1 }, style]}
    />
  );
}
`;

const ADAPTER_NAVIGATION_TS = `export function currentPages(){return [...(bridge?.pages?.()??[])];}
export interface NavigatorBridge {
  /** False while the navigation container is not ready; calls are queued until it is. */
  isReady?(): boolean;
  pages?():ReadonlyArray<{readonly route:string;readonly options:unknown}>;
  navigate(routeId: string, params: Record<string, string>): void;
  replace(routeId: string, params: Record<string, string>): void;
  goBack(delta: number): void;
  switchTab(routeId: string): void;
  reLaunch(routeId: string, params: Record<string, string>): void;
}

interface NavigationCallbacks {
  success?: (...args: any[]) => void;
  fail?: (...args: any[]) => void;
  complete?: (...args: any[]) => void;
  events?: Record<string, (...args: any[]) => void>;
}

let bridge: NavigatorBridge | null = null;
const pending: Array<(target: NavigatorBridge) => void> = [];
const ready = (target: NavigatorBridge | null): target is NavigatorBridge =>
  target !== null && (target.isReady?.() ?? true);

/**
 * Calls made before the bridge is registered and ready (an entry page's first onLoad) run in
 * order once it is, like WeChat, instead of being dropped. Callbacks fire when the call runs.
 */
export function registerNavigatorBridge(next: NavigatorBridge): void {
  bridge = next;
  flushNavigatorBridge();
}

/** Runs queued calls; call it from NavigationContainer's onReady. */
export function flushNavigatorBridge(): void {
  while (pending.length > 0 && ready(bridge)) pending.shift()!(bridge);
}

function perform(name: string, options: NavigationCallbacks | undefined, run: (target: NavigatorBridge) => void): void {
  const execute = (target: NavigatorBridge) => {
    let errMsg: string | null = null;
    try {
      run(target);
    } catch (err) {
      errMsg = \`\${name}:fail \${err instanceof Error ? err.message : String(err)}\`;
    }
    try {
      if (!errMsg) options?.success?.();
      else options?.fail?.({ errMsg });
    } finally {
      options?.complete?.();
    }
  };
  if (pending.length === 0 && ready(bridge)) execute(bridge);
  else pending.push(execute);
}

function safeDecodeQueryToken(token: string): string {
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
}

function resolveWechatRoutePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed.replace(/^\\/+/, '');
  }
  const topRoute = currentPages().at(-1)?.route ?? '';
  const baseSegments = topRoute ? topRoute.split('/').slice(0, -1) : [];
  for (const part of trimmed.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseSegments.pop();
    } else {
      baseSegments.push(part);
    }
  }
  return baseSegments.join('/');
}

export function parseWechatUrl(rawUrl: string): { routeId: string; params: Record<string, string> } {
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1);
  const routeId = resolveWechatRoutePath(rawPath);
  const params: Record<string, string> = {};
  if (rawQuery) {
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) {
        params[safeDecodeQueryToken(pair)] = '';
      } else {
        const k = safeDecodeQueryToken(pair.slice(0, eqIdx));
        const v = safeDecodeQueryToken(pair.slice(eqIdx + 1));
        params[k] = v;
      }
    }
  }
  return { routeId, params };
}

export function wxNavigateTo(options: { url: string } & NavigationCallbacks): void {
  perform('navigateTo', options, (target) => {
    const { routeId, params } = parseWechatUrl(options.url);
    target.navigate(routeId, params);
  });
}

export function wxRedirectTo(options: { url: string } & NavigationCallbacks): void {
  perform('redirectTo', options, (target) => {
    const { routeId, params } = parseWechatUrl(options.url);
    target.replace(routeId, params);
  });
}

export function wxNavigateBack(options?: { delta?: number } & NavigationCallbacks): void {
  perform('navigateBack', options, (target) => {
    target.goBack(Math.max(1, Math.floor(options?.delta ?? 1)));
  });
}

export function wxSwitchTab(options: { url: string } & NavigationCallbacks): void {
  perform('switchTab', options, (target) => {
    target.switchTab(parseWechatUrl(options.url).routeId);
  });
}

export function wxReLaunch(options: { url: string } & NavigationCallbacks): void {
  perform('reLaunch', options, (target) => {
    const { routeId, params } = parseWechatUrl(options.url);
    target.reLaunch(routeId, params);
  });
}

export interface ActivePageBridge {
  setOptions?(options: Record<string, unknown>): void;
  scrollTo?(options: { scrollTop?: number; duration?: number }): void;
  stopPullDownRefresh?(): void;
}

const activePageBridges: ActivePageBridge[] = [];

export function registerActivePageBridge(target: ActivePageBridge): () => void {
  activePageBridges.push(target);
  return () => {
    const idx = activePageBridges.lastIndexOf(target);
    if (idx >= 0) activePageBridges.splice(idx, 1);
  };
}

function findPageHandler<K extends keyof ActivePageBridge>(
  key: K,
): NonNullable<ActivePageBridge[K]> | undefined {
  for (let i = activePageBridges.length - 1; i >= 0; i--) {
    const entry = activePageBridges[i];
    if (entry && typeof entry[key] === 'function') {
      return entry[key] as NonNullable<ActivePageBridge[K]>;
    }
  }
  return undefined;
}

function runSyncPageAction(
  callbacks: NavigationCallbacks | undefined,
  action: () => void,
): void {
  let failed: unknown = null;
  let didFail = false;
  try {
    action();
  } catch (err) {
    didFail = true;
    failed = err;
  }
  try {
    if (!didFail) {
      callbacks?.success?.();
    } else {
      callbacks?.fail?.({ errMsg: failed instanceof Error ? failed.message : String(failed) });
    }
  } finally {
    callbacks?.complete?.();
  }
}

export function wxSetNavigationBarTitle(
  options: { title: string } & NavigationCallbacks,
): void {
  runSyncPageAction(options, () => {
    findPageHandler('setOptions')?.({ title: String(options.title ?? '') });
  });
}

export function wxSetNavigationBarColor(
  options: {
    frontColor: string;
    backgroundColor: string;
  } & NavigationCallbacks,
): void {
  runSyncPageAction(options, () => {
    findPageHandler('setOptions')?.({
      headerTintColor: options.frontColor,
      headerStyle: { backgroundColor: options.backgroundColor },
      headerTitleStyle: { color: options.frontColor },
    });
  });
}

export function wxPageScrollTo(
  options: {
    scrollTop?: number;
    duration?: number;
    selector?: string;
    offsetTop?: number;
  } & NavigationCallbacks,
): void {
  runSyncPageAction(options, () => {
    findPageHandler('scrollTo')?.({
      scrollTop: options.scrollTop ?? 0,
      duration: options.duration,
    });
  });
}

export function wxStopPullDownRefresh(options?: NavigationCallbacks): void {
  runSyncPageAction(options, () => {
    findPageHandler('stopPullDownRefresh')?.();
  });
}
`;

const ADAPTER_SYSTEM_TS = `import { Dimensions, Image, Platform, type EmitterSubscription } from 'react-native';

export interface SystemInfoSubset {
  platform: string;
  system: string;
  statusBarHeight: number;
  safeArea: { top: number; left: number; right: number; bottom: number; width: number; height: number };
  windowWidth: number;
  windowHeight: number;
  screenWidth: number;
  screenHeight: number;
  pixelRatio: number;
}

export function wxGetSystemInfoSync(): SystemInfoSubset {
  const win = Dimensions.get('window');
  const scr = Dimensions.get('screen');
  const statusBarHeight = Platform.OS === 'ios' ? 44 : 24;
  return {
    platform: Platform.OS,
    system: \`\${Platform.OS} \${String(Platform.Version)}\`,
    statusBarHeight,
    safeArea: {
      top: statusBarHeight,
      left: 0,
      right: win.width,
      bottom: win.height,
      width: win.width,
      height: win.height - statusBarHeight,
    },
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
  statusBarHeight: number;
  safeArea: { top: number; left: number; right: number; bottom: number; width: number; height: number };
} {
  const win = Dimensions.get('window');
  const scr = Dimensions.get('screen');
  const statusBarHeight = Platform.OS === 'ios' ? 44 : 24;
  return {
    pixelRatio: win.scale,
    screenWidth: scr.width,
    screenHeight: scr.height,
    windowWidth: win.width,
    windowHeight: win.height,
    statusBarHeight,
    safeArea: {
      top: statusBarHeight,
      left: 0,
      right: win.width,
      bottom: win.height,
      width: win.width,
      height: win.height - statusBarHeight,
    },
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

export function wxNextTick(callback: () => void): void {
  if (typeof callback !== 'function') return;
  if (typeof queueMicrotask === 'function') queueMicrotask(callback);
  else setTimeout(callback, 0);
}

const resizeSubscriptions = new Map<
  (res: { size: { windowWidth: number; windowHeight: number } }) => void,
  EmitterSubscription
>();

export function wxOnWindowResize(
  callback: (res: { size: { windowWidth: number; windowHeight: number } }) => void,
): void {
  if (typeof callback !== 'function' || resizeSubscriptions.has(callback)) return;
  const sub = Dimensions.addEventListener(
    'change',
    ({ window }: { window: { width: number; height: number } }) => {
      callback({ size: { windowWidth: window.width, windowHeight: window.height } });
    },
  );
  resizeSubscriptions.set(callback, sub);
}

export function wxOffWindowResize(
  callback?: (res: { size: { windowWidth: number; windowHeight: number } }) => void,
): void {
  if (!callback) {
    for (const sub of resizeSubscriptions.values()) sub.remove();
    resizeSubscriptions.clear();
    return;
  }
  const sub = resizeSubscriptions.get(callback);
  if (sub) {
    sub.remove();
    resizeSubscriptions.delete(callback);
  }
}

export function wxGetImageInfo(options: {
  src: string | number;
  success?: (res: { width: number; height: number; path: string; type: string }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}): void {
  const finishOk = (width: number, height: number, path: string) => {
    const res = { width, height, path, type: 'unknown' };
    try {
      options.success?.(res);
    } finally {
      options.complete?.(res);
    }
  };
  const finishFail = (msg: string) => {
    const err = { errMsg: \`getImageInfo:fail \${msg}\` };
    try {
      options.fail?.(err);
    } finally {
      options.complete?.(err);
    }
  };

  if (typeof options.src === 'number') {
    const resolved = Image.resolveAssetSource(options.src);
    if (resolved) finishOk(resolved.width || 0, resolved.height || 0, resolved.uri || '');
    else finishFail('asset not found');
    return;
  }

  const src = String(options.src ?? '');
  if (!src) {
    finishFail('empty src');
    return;
  }
  Image.getSize(
    src,
    (width, height) => finishOk(width, height, src),
    (err) => finishFail(err instanceof Error ? err.message : String(err)),
  );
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

const LIFECYCLE_TS = `import {useEffect,useRef} from 'react';
import {AppState,Dimensions} from 'react-native';
import {useNavigation} from '@react-navigation/native';
import {registerActivePageBridge} from './navigation';
interface Events{
 onLoad?():void;
 onShow?():void;
 onHide?():void;
 onReady?():void;
 onUnload?():void;
 onResize?(event:{size:{windowWidth:number;windowHeight:number}}):void;
}
export function usePageLifecycle(events:Events){
 const navigation=useNavigation();
 const latest=useRef(events);
 latest.current=events;
 useEffect(()=>{
  let visible=false;
  let active=AppState.currentState!=='background'&&AppState.currentState!=='inactive';
  let releaseBridge:(()=>void)|null=null;
  function update(focused:boolean){
    const next=active&&focused;
    if(focused&&!releaseBridge){
      releaseBridge=registerActivePageBridge({
        setOptions:(opts)=>(navigation as {setOptions?:(o:Record<string,unknown>)=>void}).setOptions?.(opts),
      });
    }else if(!focused&&releaseBridge){
      releaseBridge();
      releaseBridge=null;
    }
    if(next===visible)return;
    visible=next;
    if(next)latest.current.onShow?.();else latest.current.onHide?.();
  }
  const focus=navigation.addListener('focus',()=>update(true));
  const blur=navigation.addListener('blur',()=>update(false));
  const app=AppState.addEventListener('change',state=>{active=state==='active';update(navigation.isFocused());});
  const size=Dimensions.addEventListener('change',({window}:{window:{width:number;height:number}})=>latest.current.onResize?.({size:{windowWidth:window.width,windowHeight:window.height}}));
  latest.current.onLoad?.();
  update(navigation.isFocused());
  const frame=requestAnimationFrame(()=>latest.current.onReady?.());
  return ()=>{cancelAnimationFrame(frame);focus();blur();app.remove();size.remove();releaseBridge?.();latest.current.onUnload?.();};
 },[navigation]);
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
  'components/controls': {
    id: 'components/controls',
    targetPath: 'src/generated/runtime/components/controls.tsx',
    content: COMPONENTS_CONTROLS_TSX,
    dependencies: { react: '^19.0.0' },
  },
  'components/drag': {
    id: 'components/drag',
    targetPath: 'src/generated/runtime/components/drag.tsx',
    dependencies: {
      'react-native-gesture-handler': expoModules['react-native-gesture-handler'],
      'react-native-reanimated': expoModules['react-native-reanimated'],
      'react-native-worklets': expoModules['react-native-worklets'],
    },
    content: `import type { ViewProps } from 'react-native';
import {useMemo} from 'react';
import Animated,{useSharedValue,useAnimatedStyle} from 'react-native-reanimated';
import {Gesture,GestureDetector} from 'react-native-gesture-handler';

export function DragView({positionX,positionY,style,...props}:ViewProps & {positionX:number;positionY:number}){
  const live=useSharedValue<{x:number;y:number}|null>(null);
  // Observe touches without claiming the responder. JS still owns the source state.
  const gesture=useMemo(()=>Gesture.Manual().onTouchesMove(e=>{
    'worklet';
    const first=e.allTouches[0];
    if(first)live.value={x:first.absoluteX,y:first.absoluteY};
  }).onTouchesUp((_e,state)=>{ 'worklet'; live.value=null;state.fail(); })
    .onTouchesCancelled((_e,state)=>{ 'worklet'; live.value=null;state.fail(); }),[live]);
  const offset=useAnimatedStyle(()=>({transform:[
    {translateX:live.value?.x??positionX},{translateY:live.value?.y??positionY}
  ]}));
  return <GestureDetector gesture={gesture}><Animated.View {...props} style={[style,offset]}/></GestureDetector>;
}
`,
  },
  'components/slider': {
    id: 'components/slider',
    targetPath: 'src/generated/runtime/components/slider.tsx',
    content: SLIDER_TSX,
    dependencies: {
      '@react-native-community/slider': expoModules['@react-native-community/slider'],
    },
  },
  'components/picker': {
    id: 'components/picker',
    targetPath: 'src/generated/runtime/components/picker.tsx',
    content: PICKER_TSX,
    dependencies: { '@react-native-picker/picker': expoModules['@react-native-picker/picker'] },
  },
  'components/video': {
    id: 'components/video',
    targetPath: 'src/generated/runtime/components/video.tsx',
    content: COMPONENTS_VIDEO_TSX,
    dependencies: { 'expo-video': expoModules['expo-video'] },
  },
  'components/webview': {
    id: 'components/webview',
    targetPath: 'src/generated/runtime/components/webview.tsx',
    content: COMPONENTS_WEBVIEW_TSX,
    dependencies: { 'react-native-webview': expoModules['react-native-webview'] },
  },
  'components/ui-host': {
    id: 'components/ui-host',
    targetPath: 'src/generated/runtime/components/ui-host.tsx',
    content: COMPONENTS_UI_HOST_TSX,
    dependencies: {},
  },
  'adapters/animation': {
    id: 'adapters/animation',
    targetPath: 'src/generated/runtime/adapters/animation.ts',
    dependencies: {
      'react-native-reanimated': expoModules['react-native-reanimated'],
      'react-native-worklets': expoModules['react-native-worklets'],
    },
    content: `import type { CSSAnimationProperties } from 'react-native-reanimated';
import type {ViewStyle} from 'react-native';

type Options={duration?:number;delay?:number;timingFunction?:'linear'|'ease'|'ease-in'|'ease-out'|'ease-in-out'};
type Animation=CSSAnimationProperties<ViewStyle>;

export function animationStyle(value:unknown){
  return value&&typeof value==='object'&&'animationName' in value ? value as Animation : undefined;
}

export function wxCreateAnimation(options:Options={}){
 let current:ViewStyle={};
 let transforms:Exclude<ViewStyle['transform'],string|undefined>=[];
 const frames:{style:ViewStyle;duration:number}[]=[];
 const chain={
   opacity(value:number){current={...current,opacity:value};return chain;},
   width(value:number){current={...current,width:value};return chain;},
   height(value:number){current={...current,height:value};return chain;},
   backgroundColor(value:string){current={...current,backgroundColor:value};return chain;},
   translateX(value:number){transforms=[...transforms,{translateX:value}];return chain;},
   translateY(value:number){transforms=[...transforms,{translateY:value}];return chain;},
   translate(x:number,y:number){return chain.translateX(x).translateY(y);},
   rotate(degrees:number){transforms=[...transforms,{rotate:degrees+'deg'}];return chain;},
   scale(value:number){transforms=[...transforms,{scale:value}];return chain;},
   step(step?:Pick<Options,'duration'>){
     if(transforms.length)current={...current,transform:transforms};
     frames.push({style:{...current},duration:Math.max(0,step?.duration??options.duration??400)});
     transforms=[];
     return chain;
   },
   export():Animation{
     const duration=frames.reduce((sum,f)=>sum+f.duration,0);
     const keyframes:Record<string,ViewStyle>={};
     let elapsed=0;
     for(const frame of frames.splice(0)){
       elapsed+=frame.duration;
       keyframes[(duration?100*elapsed/duration:100)+'%']=frame.style;
     }
     return {animationName:keyframes,animationDuration:duration,animationDelay:options.delay??0,
      animationTimingFunction:options.timingFunction??'linear',animationFillMode:'forwards'};
   }
 };
 return chain;
}
`,
  },
  'adapters/request': {
    id: 'adapters/request',
    targetPath: 'src/generated/runtime/adapters/request.ts',
    content: ADAPTER_REQUEST_TS,
    dependencies: {},
  },
  'adapters/transfer': {
    id: 'adapters/transfer',
    targetPath: 'src/generated/runtime/adapters/transfer.ts',
    content: ADAPTER_TRANSFER_TS,
    dependencies: { 'expo-file-system': expoModules['expo-file-system'] },
  },
  'adapters/storage': {
    id: 'adapters/storage',
    targetPath: 'src/generated/runtime/adapters/storage.ts',
    content: ADAPTER_STORAGE_TS,
    dependencies: { 'expo-sqlite': expoModules['expo-sqlite'] },
  },
  'adapters/clipboard': {
    id: 'adapters/clipboard',
    targetPath: 'src/generated/runtime/adapters/clipboard.ts',
    content: ADAPTER_CLIPBOARD_TS,
    dependencies: { 'expo-clipboard': expoModules['expo-clipboard'] },
  },
  'adapters/location': {
    id: 'adapters/location',
    targetPath: 'src/generated/runtime/adapters/location.ts',
    content: ADAPTER_LOCATION_TS,
    dependencies: { 'expo-location': expoModules['expo-location'] },
  },
  'adapters/media': {
    id: 'adapters/media',
    targetPath: 'src/generated/runtime/adapters/media.ts',
    content: ADAPTER_MEDIA_TS,
    dependencies: { 'expo-image-picker': expoModules['expo-image-picker'] },
  },
  'adapters/media-save': {
    id: 'adapters/media-save',
    targetPath: 'src/generated/runtime/adapters/media-save.ts',
    content: ADAPTER_MEDIA_SAVE_TS,
    dependencies: {
      'expo-media-library': expoModules['expo-media-library'],
      'expo-file-system': expoModules['expo-file-system'],
    },
  },
  'adapters/audio': {
    id: 'adapters/audio',
    targetPath: 'src/generated/runtime/adapters/audio.ts',
    content: ADAPTER_AUDIO_TS,
    dependencies: { 'expo-audio': expoModules['expo-audio'] },
  },
  'adapters/network': {
    id: 'adapters/network',
    targetPath: 'src/generated/runtime/adapters/network.ts',
    content: ADAPTER_NETWORK_TS,
    dependencies: {
      '@react-native-community/netinfo': expoModules['@react-native-community/netinfo'],
    },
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
  'adapters/lifecycle': {
    id: 'adapters/lifecycle',
    targetPath: 'src/generated/runtime/adapters/lifecycle.ts',
    content: LIFECYCLE_TS,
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
