export type RuntimeTemplateId =
  | 'path'
  | 'state'
  | 'useInstance'
  | 'wxml'
  | 'components/controls'
  | 'components/drag'
  | 'components/slider'
  | 'components/picker'
  | 'adapters/animation'
  | 'adapters/request'
  | 'adapters/transfer'
  | 'adapters/storage'
  | 'adapters/storage-sync'
  | 'adapters/clipboard'
  | 'adapters/location'
  | 'adapters/media'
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
  handler: (...args: unknown[]) => void;
}

export type PropertyObserverMap = Record<
  string,
  (newValue: unknown, oldValue: unknown) => void
>;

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
    for (const key of changedKeys) {
      const propObs = Object.hasOwn(propertyObservers, key) ? propertyObservers[key] : undefined;
      if (propObs) {
        const prevVal = prevData[key];
        const nextVal = logicalData[key];
        if (!Object.is(prevVal, nextVal)) {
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
  };
}
`;

const USE_INSTANCE_TS = `import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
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
  if (storeRef.current === null) {
    const observers: ObserverRegistration[] = [];
    const propertyObservers: PropertyObserverMap = {};
    const store = createInstanceStore(createInitialData(), observers, { propertyObservers });
    if (createObservers) {
      observers.push(...createObservers(store));
    }
    if (createPropertyObservers) {
      Object.assign(propertyObservers, createPropertyObservers(store));
    }
    storeRef.current = store;
  }

  const store = storeRef.current;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useLayoutEffect(() => {
    store.markCommitted(snapshot.revision);
  }, [store, snapshot.revision]);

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
  currentTarget: {
    id?: string;
    dataset: TDataset;
  };
}

export function createWxmlEvent<
  TDetail = Record<string, unknown>,
  TDataset = Record<string, unknown>,
>(type: string, detail: TDetail, dataset: TDataset, id?: string,native?:{touches:readonly NativePoint[];changedTouches:readonly NativePoint[];timestamp:number}): WxmlEvent<TDetail, TDataset> {
  return {
    type,
    detail,
    touches:native?.touches.map(point)??[],
    changedTouches:native?.changedTouches.map(point)??[],
    timeStamp:native?.timestamp??Date.now(),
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
 writeFile(o:FileArg&{data:string}){operation(o,()=>write(privatePath(o.filePath),o.data,o.encoding??'utf8'));},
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

`;
const ADAPTER_TRANSFER_TS =
  `import * as FS from 'expo-file-system/legacy';
export const USER_DATA_PATH=(FS.documentDirectory??'').replace(/\\/$/,'');
const cacheRoot=(FS.cacheDirectory??'').replace(/\\/$/,'');
const read=(path:string,encoding:'utf8'|'base64')=>FS.readAsStringAsync(path,{encoding});
const write=(path:string,value:string,encoding:'utf8'|'base64')=>FS.writeAsStringAsync(path,value,{encoding});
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

const BARE_TRANSFER_TS =
  `import * as FS from 'react-native-fs';
export const USER_DATA_PATH=FS.DocumentDirectoryPath;
const cacheRoot=FS.CachesDirectoryPath;
const read=FS.readFile,write=FS.writeFile,move=FS.moveFile,copy=FS.copyFile,list=FS.readdir,remove=FS.unlink;
const mkdir=(path:string,_recursive:boolean)=>FS.mkdir(path);
async function stat(path:string){
 const info=await FS.stat(path);
 return {size:Number(info.size),isDirectory:()=>info.isDirectory(),isFile:()=>info.isFile()};
}
export function wxDownloadFile(o:WxDownloadFileOptions){
 return start('downloadFile',o,async(b,signal)=>{
  const path=privatePath(o.filePath??temporary());
  const job=FS.downloadFile({fromUrl:o.url,toFile:path,headers:o.header,begin:r=>b.emitHeaders(r.headers),
    progress:p=>b.emitProgress({totalBytesWritten:p.bytesWritten,totalBytesExpectedToWrite:p.contentLength,progress:progress(p.bytesWritten,p.contentLength)})});
  signal.addEventListener('abort',()=>FS.stopDownload(job.jobId),{once:true});
  const result=await job.promise;
  return {statusCode:result.statusCode,tempFilePath:path,...(o.filePath?{filePath:path}:{})};
 });
}
export function wxUploadFile(o:WxUploadFileOptions){
 return start('uploadFile',o,async(b,signal)=>{
  const job=FS.uploadFiles({toUrl:o.url,fields:o.formData,headers:o.header,files:[{name:o.name,filename:o.fileName??o.filePath.split('/').pop()??'file',filepath:o.filePath,filetype:o.mimeType??'application/octet-stream'}],
   progress:p=>b.emitProgress({totalBytesSent:p.totalBytesSent,totalBytesExpectedToSend:p.totalBytesExpectedToSend,progress:progress(p.totalBytesSent,p.totalBytesExpectedToSend)})});
  signal.addEventListener('abort',()=>FS.stopUpload(job.jobId),{once:true});
  const result=await job.promise;
  return {statusCode:result.statusCode,data:result.body};
 });
}
` + TRANSFER_API;

const COMPONENTS_CONTROLS_TSX = `import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageStyle,
  type StyleProp,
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

  const toggle = useCallback((value: string, nextChecked: boolean) => {
    valuesRef.current.set(value, nextChecked);
    const selected: string[] = [];
    for (const [k, v] of valuesRef.current.entries()) {
      if (v) selected.push(k);
    }
    onChangeRef.current?.(selected);
  }, []);

  return (
    <CheckboxGroupContext.Provider value={{ register, toggle }}>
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
  const [isChecked, setIsChecked] = useState(Boolean(checked));

  useEffect(() => {
    const next = Boolean(checked);
    setIsChecked(next);
    group?.register(value, next);
  }, [checked, value, group]);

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

  return (
    <RadioGroupContext.Provider value={{ selected, select }}>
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
  const [localChecked, setLocalChecked] = useState(Boolean(checked));

  useEffect(() => {
    if (checked) {
      if (group) group.select(value);
      else setLocalChecked(true);
    }
  }, [checked, value, group]);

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

function parseSimpleRichHtml(html: string): WxRichTextNode[] {
  const out: WxRichTextNode[] = [];
  const stripped = html
    .replace(/<br\\s*\\/?>/gi, '\\n')
    .replace(/<\\/(p|div|li|h[1-6])>/gi, '\\n')
    .replace(/<[^>]+>/g, '');
  if (stripped) {
    out.push({ type: 'text', text: stripped });
  }
  return out;
}

function renderRichNode(
  node: WxRichTextNode,
  key: string,
  inheritedTextStyle?: StyleProp<TextStyle>,
): ReactNode {
  if (node.type === 'text') {
    return (
      <Text key={key} style={inheritedTextStyle}>
        {node.text ?? ''}
      </Text>
    );
  }

  const tag = (node.name || 'div').toLowerCase();
  if (tag === 'br') {
    return <Text key={key}>{'\\n'}</Text>;
  }
  if (tag === 'img' && node.attrs?.src) {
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

  const children = (node.children ?? []).map((child, idx) =>
    renderRichNode(child, \`\${key}_\${idx}\`, nextTextStyle),
  );

  if (tag === 'span' || tag === 'strong' || tag === 'b' || tag === 'em' || tag === 'i' || tag === 'a') {
    return (
      <Text key={key} style={nextTextStyle}>
        {children}
      </Text>
    );
  }

  return (
    <View key={key} style={tag === 'p' ? controlsStyles.richParagraph : undefined}>
      {children}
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
      const text = await response.text();
      clearTimeout(timer);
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

const ADAPTER_STORAGE_TS = `import AsyncStorage from '@react-native-async-storage/async-storage';

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  clear?(): Promise<void>;
}

let storageProvider: AsyncStorageLike = AsyncStorage;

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

const ADAPTER_STORAGE_SYNC_TS = `import { MMKV } from 'react-native-mmkv';

const mmkv = new MMKV();

export function wxGetStorageSync<T = unknown>(key: string): T | string {
  const raw = mmkv.getString(key);
  if (raw === undefined) return '';
  try {
    return JSON.parse(raw) as T;
  } catch {
    return raw;
  }
}

export function wxSetStorageSync(key: string, data: unknown): void {
  const serialized = JSON.stringify(data);
  mmkv.set(key, serialized);
}

export function wxRemoveStorageSync(key: string): void {
  mmkv.delete(key);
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

function mediaAdapter(expo: boolean) {
  const provider = expo
    ? "import * as ImagePicker from 'expo-image-picker';"
    : `import {launchImageLibrary} from 'react-native-image-picker';
const ImagePicker={
 async launchImageLibraryAsync(o:{mediaTypes:string[];allowsMultipleSelection:boolean;selectionLimit:number}){
  const r=await launchImageLibrary({mediaType:o.mediaTypes.includes('videos')?'mixed':'photo',selectionLimit:o.selectionLimit});
  if(r.errorCode)throw new Error(r.errorMessage??r.errorCode);
  return {canceled:r.didCancel,assets:(r.assets??[]).flatMap(a=>a.uri?[{uri:a.uri,fileSize:a.fileSize,type:a.type?.startsWith('video/')?'video':'image'}]:[])};
 }
};`;
  const permission = (name: string) =>
    expo
      ? `const perm=await ImagePicker.requestMediaLibraryPermissionsAsync();
      if(!perm.granted){
        options?.fail?.({errMsg:'${name}:fail auth deny'});
        return;
      }`
      : '';
  return `${provider}

export function wxChooseImage(options?: {
  count?: number;
  success?: (res: { tempFilePaths: string[]; tempFiles: Array<{ path: string; size: number }> }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}): void {
  void (async () => {
    try {
      ${permission('chooseImage')}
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
      ${permission('chooseMedia')}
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
`;
}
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
  value?: number | string;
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
  return (
    <Slider
      nativeID={nativeID}
      minimumValue={Number(min) || 0}
      maximumValue={Number(max) || 100}
      step={Number(step) || 1}
      value={Number(value) || 0}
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
  value?: number | string;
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
  return (
    <View style={style}>
      {children}
      <Picker
        testID={nativeID}
        enabled={!disabled}
        selectedValue={selectedIndex}
        onValueChange={(_itemValue: unknown, idx: number) => onChange?.(idx)}
      >
        {range.map((item, idx) => {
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

const ADAPTER_NAVIGATION_TS = `export function currentPages(){return bridge?.pages?.()??[];}
export interface NavigatorBridge {
  pages?():ReadonlyArray<{readonly route:string;readonly options:unknown}>;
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

const LIFECYCLE_TS = `import {useEffect,useRef} from 'react';
import {AppState,Dimensions} from 'react-native';
import {useNavigation} from '@react-navigation/native';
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
  function update(focused:boolean){
    const next=active&&focused;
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
  return ()=>{cancelAnimationFrame(frame);focus();blur();app.remove();size.remove();update(false);latest.current.onUnload?.();};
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
      'react-native-gesture-handler': '~3.3.0',
      'react-native-reanimated': '4.7.1',
      'react-native-worklets': '0.13.0',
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
    dependencies: { '@react-native-community/slider': '^4.5.0' },
  },
  'components/picker': {
    id: 'components/picker',
    targetPath: 'src/generated/runtime/components/picker.tsx',
    content: PICKER_TSX,
    dependencies: { '@react-native-picker/picker': '^2.11.0' },
  },
  'adapters/animation': {
    id: 'adapters/animation',
    targetPath: 'src/generated/runtime/adapters/animation.ts',
    dependencies: { 'react-native-reanimated': '4.7.1', 'react-native-worklets': '0.13.0' },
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
    dependencies: { 'expo-file-system': '~58.0.18' },
  },
  'adapters/storage': {
    id: 'adapters/storage',
    targetPath: 'src/generated/runtime/adapters/storage.ts',
    content: ADAPTER_STORAGE_TS,
    dependencies: { '@react-native-async-storage/async-storage': '^2.1.0' },
  },
  'adapters/storage-sync': {
    id: 'adapters/storage-sync',
    targetPath: 'src/generated/runtime/adapters/storage-sync.ts',
    content: ADAPTER_STORAGE_SYNC_TS,
    dependencies: { 'react-native-mmkv': '^3.2.0' },
  },
  'adapters/clipboard': {
    id: 'adapters/clipboard',
    targetPath: 'src/generated/runtime/adapters/clipboard.ts',
    content: ADAPTER_CLIPBOARD_TS,
    dependencies: { 'expo-clipboard': '~58.0.4' },
  },
  'adapters/location': {
    id: 'adapters/location',
    targetPath: 'src/generated/runtime/adapters/location.ts',
    content: ADAPTER_LOCATION_TS,
    dependencies: { 'expo-location': '~58.0.24' },
  },
  'adapters/media': {
    id: 'adapters/media',
    targetPath: 'src/generated/runtime/adapters/media.ts',
    content: mediaAdapter(true),
    dependencies: { 'expo-image-picker': '~58.0.10' },
  },
  'adapters/network': {
    id: 'adapters/network',
    targetPath: 'src/generated/runtime/adapters/network.ts',
    content: ADAPTER_NETWORK_TS,
    dependencies: { '@react-native-community/netinfo': '12.0.1' },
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

const bareAdapters: Partial<Record<RuntimeTemplateId, string>> = {
  'adapters/transfer': BARE_TRANSFER_TS,
  'adapters/clipboard': ADAPTER_CLIPBOARD_TS.replace(
    "import * as Clipboard from 'expo-clipboard';",
    "import Clipboard from '@react-native-clipboard/clipboard';",
  )
    .replace('setStringAsync', 'setString')
    .replace('getStringAsync', 'getString'),
  'adapters/location': ADAPTER_LOCATION_TS.replace(
    "import * as Location from 'expo-location';",
    `import Geolocation from '@react-native-community/geolocation';
const Location={
 requestForegroundPermissionsAsync:()=>new Promise<{status:string}>(resolve=>Geolocation.requestAuthorization(()=>resolve({status:'granted'}),()=>resolve({status:'denied'}))),
 getCurrentPositionAsync:(_:object)=>new Promise<{coords:{latitude:number;longitude:number;speed:number|null;accuracy:number;altitude:number|null}}>((resolve,reject)=>Geolocation.getCurrentPosition(resolve,reject)),
};`,
  ),
  'adapters/media': mediaAdapter(false),
};
export function getRuntimeTemplate(id: RuntimeTemplateId, profile = 'expo'): RuntimeTemplate {
  const base = RUNTIME_TEMPLATES[id];
  const content = profile !== 'expo' && bareAdapters[id];
  const dependencies: Partial<Record<RuntimeTemplateId, Record<string, string>>> = {
    'adapters/transfer': { 'react-native-fs': '2.20.0' },
    'adapters/location': { '@react-native-community/geolocation': '3.4.0' },
    'adapters/clipboard': { '@react-native-clipboard/clipboard': '1.17.2' },
    'adapters/media': { 'react-native-image-picker': '8.3.0' },
  };
  return content ? { ...base, content, dependencies: dependencies[id] ?? base.dependencies } : base;
}
