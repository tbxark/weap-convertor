import {
  MemoryVirtualFileSystem,
  ConfigFileSchema,
  isWindowsReservedName,
  type CompileOptions,
  type CompileResult,
  type GeneratedFile,
} from '@weapp-convertor/core';
import { unzipSync, zipSync, strToU8 } from 'fflate';
export type BrowserFiles = Record<string, string | Uint8Array>;
export interface BrowserInput {
  kind: 'component' | 'project';
  files: BrowserFiles;
  componentName: string;
  entry?: string;
  options?: Partial<Omit<CompileOptions, 'plugins' | 'targets' | 'signal' | 'fs'>>;
}

function checkName(path: string, seen: Set<string>) {
  const key = path.normalize('NFC').toLowerCase();
  if (
    seen.has(key) ||
    /[\\:\0]/.test(path) ||
    isWindowsReservedName(path) ||
    path.split('/').some((p) => !p || /[. ]$/.test(p) || p === '__proto__')
  )
    throw new Error('Unsafe or duplicate ZIP path: ' + path);
  seen.add(key);
}

export function importZip(bytes: Uint8Array): BrowserFiles {
  let total = 0;
  const seen = new Set<string>();
  const entries = unzipSync(bytes, {
    filter(file) {
      if (file.name.endsWith('/')) return false;
      checkName(file.name, seen);
      total += file.originalSize;
      if (total > 128 * 1024 * 1024 || file.originalSize > 10 * 1024 * 1024 || seen.size > 10000)
        throw new Error('Archive exceeds project limits');
      return !/(^|\/)(node_modules|\.git|__MACOSX|\.weapp-convertor|miniprogram_npm)(\/|$)/.test(
        file.name,
      );
    },
  });
  return decodeProject(entries);
}
export function decodeProject(entries: Record<string, Uint8Array>): BrowserFiles {
  const files: BrowserFiles = Object.create(null);
  const paths = Object.keys(entries);
  let prefix = '';
  while (
    paths.length &&
    !paths.includes(prefix + 'app.json') &&
    !paths.includes(prefix + 'project.config.json')
  ) {
    const next = paths[0]!.indexOf('/', prefix.length);
    if (next < 0) break;
    const dir = paths[0]!.slice(0, next + 1);
    if (!paths.every((p) => p.startsWith(dir))) break;
    prefix = dir;
  }
  for (const [name, bytes] of Object.entries(entries)) {
    files[name.slice(prefix.length)] = /\.(json|wxml|wxs|[jt]s|wxss|css|less|s[ac]ss)$/i.test(name)
      ? new TextDecoder().decode(bytes)
      : bytes;
  }
  return files;
}
export function exportZip(files: readonly Pick<GeneratedFile, 'path' | 'content'>[]) {
  const seen = new Set<string>();
  const entries: Record<string, Uint8Array> = Object.create(null);
  for (const { path, content } of files) {
    checkName(path, seen);
    entries[path] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(entries, { level: 0, mtime: new Date(2022, 0, 1) });
}
const database = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('weapp-convertor', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('stages');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
let db: Promise<IDBDatabase> | undefined;
async function transact<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const connection = await (db ??= database());
  return new Promise((resolve, reject) => {
    const request = operation(connection.transaction('stages', mode).objectStore('stages'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
export async function compileInBrowser(input: BrowserInput): Promise<CompileResult> {
  const { compileEntry, compileProject } = await import('@weapp-convertor/compiler');
  const fs = new MemoryVirtualFileSystem(input.files);
  const options = ConfigFileSchema.parse({
    migration: input.kind,
    ...input.options,
  }) as Partial<CompileOptions>;
  const namespace = import.meta.url + '|';
  if (typeof indexedDB !== 'undefined' && !import.meta.url.includes('/dist/compile.js'))
    options.cache = {
      read: (key) =>
        transact<string | undefined>('readonly', (store) => store.get(namespace + key)),
      write: async (key, data) => {
        await transact('readwrite', (store) => store.put(data, namespace + key));
      },
    };
  if (input.kind === 'project') return compileProject({ root: input.componentName, fs }, options);
  const paths = Object.keys(input.files).filter((p) => p.endsWith('.wxml'));
  const entry =
    input.entry ??
    (paths.includes('index.wxml') ? 'index.wxml' : paths.length === 1 ? paths[0] : undefined);
  if (!entry || !(await fs.exists(entry))) throw new Error('Expected one existing WXML entry');
  return compileEntry(fs, entry, input.componentName, options);
}
export function compileZip(
  bytes: Uint8Array,
  name = 'project',
  options: BrowserInput['options'] = {},
) {
  return compileInBrowser({
    kind: 'project',
    componentName: name,
    files: importZip(bytes),
    options,
  });
}
