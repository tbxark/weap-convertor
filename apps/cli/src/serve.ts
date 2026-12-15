import http from 'node:http';
import { z } from 'zod';
import {
  ConfigFileSchema,
  MemoryVirtualFileSystem,
  type CompileOptions,
  type CompileResult,
  type ComponentInput,
} from '@weapp-convertor/core';
import { compile, compileProject } from '@weapp-convertor/compiler';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const CompileRequestSchema = z
  .object({
    kind: z.enum(['component', 'project']).default('component'),
    componentName: z.string().min(1).max(64).default('Demo'),
    entry: z.string().optional(),
    files: z.record(z.string(), z.string()),
    options: ConfigFileSchema.optional(),
  })
  .strict();

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // same-origin / curl / Vite proxy
  try {
    const url = new URL(origin);
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<CompileOptions> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<CompileOptions>;
}

export async function handleApiCompile(rawPayload: unknown): Promise<CompileResult> {
  const req = CompileRequestSchema.parse(rawPayload);
  const vfs = new MemoryVirtualFileSystem(req.files);
  const opts = stripUndefined((req.options ?? {}) as Record<string, unknown>);

  if (req.kind === 'project') {
    return compileProject(
      { root: req.componentName, fs: vfs },
      { ...opts, migration: opts.migration ?? 'project' },
    );
  }

  const fileKeys = Object.keys(req.files);
  const wxmlPath = req.entry ?? fileKeys.find((k) => k.endsWith('.wxml')) ?? 'index.wxml';
  const wxml = req.files[wxmlPath] ?? '';
  const base = wxmlPath.replace(/\.wxml$/, '');
  const scriptPath = [`${base}.ts`, `${base}.js`].find((k) => k in req.files);
  const stylePath = ['.wxss', '.css', '.less', '.scss', '.sass']
    .map((ext) => `${base}${ext}`)
    .find((k) => k in req.files);
  const jsonPath = `${base}.json` in req.files ? `${base}.json` : undefined;

  const input: ComponentInput = {
    componentName: req.componentName,
    filename: wxmlPath,
    wxml,
    ...(scriptPath ? { script: { path: scriptPath, content: req.files[scriptPath]! } } : {}),
    ...(stylePath ? { styles: [{ path: stylePath, content: req.files[stylePath]! }] } : {}),
    ...(jsonPath ? { json: { path: jsonPath, content: req.files[jsonPath]! } } : {}),
  };

  return compile(input, {
    ...opts,
    fs: vfs,
    migration: opts.migration === 'project' ? 'component' : (opts.migration ?? 'component'),
  });
}

export function startCompilerServer(options: { port?: number; token?: string } = {}): http.Server {
  const port = options.port ?? 4310;
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }

    if (options.token && req.headers['x-mp-token'] !== options.token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/api/health') {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && (req.url === '/api/compile' || req.url === '/api/inspect')) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      try {
        const body = await readJsonBody(req);
        const result = await handleApiCompile(body);
        clearTimeout(timer);
        if (req.url === '/api/inspect') {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              status: result.status,
              diagnostics: result.diagnostics,
              manifest: result.manifest,
            }),
          );
          return;
        }
        res.writeHead(200);
        res.end(
          JSON.stringify({
            status: result.status,
            diagnostics: result.diagnostics,
            manifest: result.manifest,
            files: result.files.map((f) => ({
              path: f.path,
              kind: f.kind,
              content:
                typeof f.content === 'string'
                  ? f.content
                  : `[binary ${f.content.byteLength} bytes]`,
            })),
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`weapp-convertor compiler server listening on http://127.0.0.1:${port}\n`);
  });

  return server;
}
