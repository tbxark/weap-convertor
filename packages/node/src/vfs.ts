import fs from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';
import {
  hasPathTraversal,
  isWindowsReservedName,
  normalizePosixPath,
  VfsSecurityError,
  type VirtualFileSystem,
} from '@weapp-convertor/core';

export interface NodeVfsOptions {
  ignore?: string[];
  maxFileBytes?: number;
}

export class NodeVirtualFileSystem implements VirtualFileSystem {
  private readonly rootAbs: string;
  private rootRealPromise: Promise<string> | null = null;
  private readonly ignore: string[];
  private readonly maxFileBytes: number;

  constructor(rootDir: string, options: NodeVfsOptions = {}) {
    this.rootAbs = path.resolve(rootDir);
    this.ignore = options.ignore ?? ['**/node_modules/**', '**/dist/**', '**/.git/**'];
    this.maxFileBytes = options.maxFileBytes ?? 10 * 1024 * 1024;
  }

  private getRootReal(): Promise<string> {
    if (!this.rootRealPromise) {
      this.rootRealPromise = fs.realpath(this.rootAbs);
    }
    return this.rootRealPromise;
  }

  private async resolveInsideRoot(rawPath: string, mustExist: boolean): Promise<string> {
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

    const candidate = path.resolve(this.rootAbs, norm);
    const rootReal = await this.getRootReal();

    const relAbs = path.relative(this.rootAbs, candidate);
    if (relAbs.startsWith('..') || path.isAbsolute(relAbs)) {
      throw new VfsSecurityError(`Path escapes root: ${rawPath}`);
    }

    if (mustExist) {
      const real = await fs.realpath(candidate);
      const relReal = path.relative(rootReal, real);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new VfsSecurityError(`Symlink escapes root: ${rawPath}`);
      }
      const stat = await fs.stat(real);
      if (stat.size > this.maxFileBytes) {
        throw new VfsSecurityError(
          `File "${norm}" exceeds max allowed size (${this.maxFileBytes} bytes)`,
        );
      }
      return real;
    }

    return candidate;
  }

  async exists(rawPath: string): Promise<boolean> {
    try {
      const real = await this.resolveInsideRoot(rawPath, true);
      const stat = await fs.stat(real);
      return stat.isFile();
    } catch {
      return false;
    }
  }

  async readText(rawPath: string): Promise<string> {
    const real = await this.resolveInsideRoot(rawPath, true);
    return fs.readFile(real, 'utf8');
  }

  async readBinary(rawPath: string): Promise<Uint8Array> {
    const real = await this.resolveInsideRoot(rawPath, true);
    const buf = await fs.readFile(real);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async list(dir?: string): Promise<string[]> {
    const base = dir ? await this.resolveInsideRoot(dir, false) : this.rootAbs;
    const files = await glob('**/*', {
      cwd: base,
      onlyFiles: true,
      ignore: this.ignore,
      dot: false,
      followSymbolicLinks: false,
    });
    return files.map((f) => normalizePosixPath(dir ? `${dir}/${f}` : f)).sort();
  }

  async realpath(rawPath: string): Promise<string> {
    return this.resolveInsideRoot(rawPath, true);
  }
}
