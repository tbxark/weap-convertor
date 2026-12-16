/* global fetch */
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_URL = 'https://developers.weixin.qq.com';
const ENTRY_URL = `${BASE_URL}/miniprogram/dev/reference/`;
const OUT_DIR = path.resolve('refs/weapp-reference');

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,text/markdown,text/plain,*/*',
};

async function fetchText(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

function toMdUrl(refPath) {
  if (refPath.endsWith('.md')) return refPath;
  if (refPath.endsWith('/')) return `${refPath}index.md`;
  if (refPath.endsWith('.html')) return refPath.replace(/\.html$/, '.md');
  return `${refPath}.md`;
}

function toLocalRelPath(mdPath) {
  const prefix = '/miniprogram/dev/reference/';
  if (!mdPath.startsWith(prefix) || !mdPath.endsWith('.md') || mdPath.split('/').includes('..')) {
    throw new Error('Invalid reference path: ' + mdPath);
  }
  return mdPath.slice(prefix.length);
}

const indexHtml = await fetchText(ENTRY_URL);
const matches = indexHtml.match(/\/miniprogram\/dev\/reference\/[a-zA-Z0-9_./-]*/g) ?? [];

// Collect all non-xr-frame core framework reference docs (index, configuration, api, wxml, wxs, scene-list)
const uniquePagePaths = [...new Set(matches)].filter((p) => !p.includes('/xr-frame/')).sort();

console.log(`Found ${uniquePagePaths.length} reference doc routes.`);

await fs.mkdir(OUT_DIR, { recursive: true });

let downloaded = 0;
const failed = [];

for (const pagePath of uniquePagePaths) {
  let mdPath = toMdUrl(pagePath);
  try {
    let mdContent;
    try {
      mdContent = await fetchText(`${BASE_URL}${mdPath}`);
    } catch {
      // Fallback: inspect HTML <link rel="alternate" type="text/markdown" href="...">
      const html = await fetchText(`${BASE_URL}${pagePath}`);
      const altMatch = html.match(
        /<link\s+rel="alternate"\s+type="text\/markdown"\s+href="([^"]+)"/i,
      );
      if (!altMatch?.[1]) throw new Error(`No markdown alternate link found on ${pagePath}`);
      mdPath = altMatch[1];
      mdContent = await fetchText(`${BASE_URL}${mdPath}`);
    }

    const relOut = toLocalRelPath(mdPath);
    const outFile = path.join(OUT_DIR, relOut);
    await fs.mkdir(path.dirname(outFile), { recursive: true });
    await fs.writeFile(outFile, mdContent, 'utf8');
    downloaded++;
    console.log(`Saved ${relOut}`);
  } catch (err) {
    failed.push({ pagePath, error: err instanceof Error ? err.message : String(err) });
  }
}

console.log(`\nDone. Downloaded ${downloaded} markdown files to ${OUT_DIR}.`);
if (failed.length > 0) {
  console.warn('Failed routes:', failed);
}
