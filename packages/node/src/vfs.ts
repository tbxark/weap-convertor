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

  private async resolveInsideRoot(rawPath: string, directory = false): Promise<string> {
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
    if (relAbs === '..' || relAbs.startsWith('..' + path.sep) || path.isAbsolute(relAbs)) {
      throw new VfsSecurityError(`Path escapes root: ${rawPath}`);
    }

    const real = await fs.realpath(candidate);
    const relReal = path.relative(rootReal, real);
    if (relReal === '..' || relReal.startsWith('..' + path.sep) || path.isAbsolute(relReal)) {
      throw new VfsSecurityError(`Symlink escapes root: ${rawPath}`);
    }
    const stat = await fs.stat(real);
    if (directory ? !stat.isDirectory() : !stat.isFile())
      throw new VfsSecurityError('Unexpected file type: ' + norm);
    if (!directory && stat.size > this.maxFileBytes) {
      throw new VfsSecurityError(
        `File "${norm}" exceeds max allowed size (${this.maxFileBytes} bytes)`,
      );
    }
    return real;
  }

  async exists(rawPath: string): Promise<boolean> {
    try {
      await this.resolveInsideRoot(rawPath);
      return true;
    } catch {
      return false;
    }
  }

  async readText(rawPath: string): Promise<string> {
    const real = await this.resolveInsideRoot(rawPath);
    return fs.readFile(real, 'utf8');
  }

  async readBinary(rawPath: string): Promise<Uint8Array> {
    const real = await this.resolveInsideRoot(rawPath);
    const buf = await fs.readFile(real);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async list(dir?: string): Promise<string[]> {
    const base = dir ? await this.resolveInsideRoot(dir, true) : this.rootAbs;
    const files = await glob('**/*', {
      cwd: base,
      onlyFiles: true,
      ignore: this.ignore,
      dot: false,
      followSymbolicLinks: false,
    });
    const cleanDir = dir ? normalizePosixPath(dir).replace(/^\/+/, '') : '';
    return files.map((f) => normalizePosixPath(cleanDir ? `${cleanDir}/${f}` : f)).sort();
  }

  async realpath(rawPath: string): Promise<string> {
    return this.resolveInsideRoot(rawPath);
  }
}
