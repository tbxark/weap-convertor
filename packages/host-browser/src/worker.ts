import { compileInBrowser, type BrowserInput } from './compile.js';
globalThis.onmessage = async ({ data }: MessageEvent<BrowserInput>) => {
  try {
    globalThis.postMessage({ result: await compileInBrowser(data) });
  } catch (e) {
    globalThis.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
