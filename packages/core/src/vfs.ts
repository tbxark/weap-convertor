import type { VirtualFileSystem } from './contracts.js';
import { decodeUtf8, encodeUtf8 } from './hash.js';
import { hasPathTraversal, isWindowsReservedName, normalizePosixPath } from './path.js';

export class VfsSecurityError extends Error {
  readonly code: string;
  constructor(message: string, code = 'MP7001') {
    super(message);
    this.name = 'VfsSecurityError';
    this.code = code;
  }
}

export class MemoryVirtualFileSystem implements VirtualFileSystem {
  private readonly files = new Map<string, Uint8Array>();

  constructor(initialFiles?: Record<string, string | Uint8Array>) {
    if (initialFiles) {
      for (const [rawPath, content] of Object.entries(initialFiles)) {
        this.setFile(rawPath, content);
      }
    }
  }

  private normalizeAndValidate(rawPath: string): string {
    if (rawPath.includes('\0')) {
      throw new VfsSecurityError(`Null byte in path: ${rawPath}`);
    }
    const trimmed = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
    if (hasPathTraversal(trimmed)) {
      throw new VfsSecurityError(`Path traversal denied: ${rawPath}`);
    }
    const norm = normalizePosixPath(trimmed);
    if (isWindowsReservedName(norm)) {
      throw new VfsSecurityError(`Windows reserved filename denied: ${rawPath}`);
    }
    return norm;
  }

  setFile(rawPath: string, content: string | Uint8Array): void {
    const norm = this.normalizeAndValidate(rawPath);
    const bytes = typeof content === 'string' ? encodeUtf8(content) : new Uint8Array(content);
    this.files.set(norm, bytes);
  }

  async exists(rawPath: string): Promise<boolean> {
    try {
      const norm = this.normalizeAndValidate(rawPath);
      return this.files.has(norm);
    } catch {
      return false;
    }
  }

  async readText(rawPath: string): Promise<string> {
    const bytes = await this.readBinary(rawPath);
    return decodeUtf8(bytes);
  }

  async readBinary(rawPath: string): Promise<Uint8Array> {
    const norm = this.normalizeAndValidate(rawPath);
    const content = this.files.get(norm);
    if (!content) {
      throw new Error(`File not found in MemoryVirtualFileSystem: ${norm}`);
    }
    return new Uint8Array(content);
  }

  async list(dir?: string): Promise<string[]> {
    const prefix = dir ? this.normalizeAndValidate(dir) : '';
    const results: string[] = [];
    for (const file of this.files.keys()) {
      if (!prefix || prefix === '.' || file === prefix || file.startsWith(`${prefix}/`)) {
        results.push(file);
      }
    }
    return results.sort();
  }
}
