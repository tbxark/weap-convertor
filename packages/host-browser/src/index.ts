export * from './compile.js';
import type { BrowserInput } from './compile.js';
import type { CompileResult } from '@weapp-convertor/core';
export function createBrowserCompiler(
  factory = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
) {
  let worker: Worker | undefined;
  let cancel: (() => void) | undefined;
  const close = () => {
    cancel?.();
    worker?.terminate();
    worker = undefined;
  };
  return {
    close,
    compile(input: BrowserInput, signal?: AbortSignal): Promise<CompileResult> {
      if (cancel) close();
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const w = (worker ??= factory());
        const finish = () => {
          signal?.removeEventListener('abort', close);
          cancel = undefined;
        };
        cancel = () => {
          finish();
          reject(new DOMException('Cancelled', 'AbortError'));
        };
        signal?.addEventListener('abort', close, { once: true });
        w.onmessage = (event) => {
          finish();
          if (event.data.error) reject(new Error(event.data.error));
          else resolve(event.data.result);
        };
        w.onerror = (event) => {
          finish();
          close();
          reject(new Error(event.message || 'Compiler worker failed'));
        };
        w.postMessage(input);
      });
    },
  };
}
