import { sha256 } from './hash.js';

const RESERVED_IDENTIFIERS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'as',
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
  'yield',
  'await',
  'async',
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'eval',
  'arguments',
  'React',
  'View',
  'Text',
  'Image',
  'Pressable',
  'TextInput',
  'ScrollView',
  'Switch',
  'StyleSheet',
  'props',
  'data',
  'handlers',
  'styles',
]);

export function sanitizeIdentifier(raw: string, fallback = 'item'): string {
  let cleaned = raw.replace(/[^a-zA-Z0-9_$]/g, '_');
  if (!cleaned || /^[0-9]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned === '_') return fallback;
  return cleaned;
}

export function toPascalCase(raw: string): string {
  const parts = raw
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'Component';
  const joined = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return /^[0-9]/.test(joined) ? `C${joined}` : joined;
}

export function toCamelCase(raw: string): string {
  const pascal = toPascalCase(raw);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

export class SymbolAllocator {
  private readonly scopes = new Map<string, Set<string>>();

  allocate(scope: string, preferred: string): string {
    let used = this.scopes.get(scope);
    if (!used) {
      used = new Set(RESERVED_IDENTIFIERS);
      this.scopes.set(scope, used);
    }

    const base = sanitizeIdentifier(preferred);
    if (!used.has(base)) {
      used.add(base);
      return base;
    }

    let counter = 2;
    while (used.has(`${base}_${counter}`)) {
      counter++;
    }
    const candidate = `${base}_${counter}`;
    used.add(candidate);
    return candidate;
  }

  reserve(scope: string, name: string): void {
    let used = this.scopes.get(scope);
    if (!used) {
      used = new Set(RESERVED_IDENTIFIERS);
      this.scopes.set(scope, used);
    }
    used.add(name);
  }
}

export function createNodeId(file: string, start: number, kind: string): string {
  return `${kind}_${sha256(`${file}:${start}:${kind}`).slice(0, 10)}`;
}
