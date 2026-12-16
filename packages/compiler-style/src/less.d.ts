declare module 'less' {
  export interface LessRenderOptions {
    filename?: string;
    javascriptEnabled?: boolean;
    plugins?: LessPlugin[];
    sourceMap?: {
      outputSourceFiles?: boolean;
      sourceMapBasepath?: string;
      sourceMapRootpath?: string;
    };
  }

  export interface LessRenderOutput {
    css: string;
    map?: string;
    imports: string[];
  }

  export interface LessLoadedFile {
    contents: string;
    filename: string;
  }

  export class AbstractFileManager {
    supports(
      filename: string,
      currentDirectory: string,
      options: Record<string, unknown>,
      environment: unknown,
    ): boolean;
    supportsSync(
      filename: string,
      currentDirectory: string,
      options: Record<string, unknown>,
      environment: unknown,
    ): boolean;
    loadFile(
      filename: string,
      currentDirectory: string,
      options: Record<string, unknown>,
      environment: unknown,
    ): Promise<LessLoadedFile>;
    getPath(filename: string): string;
    tryAppendLessExtension(filename: string): string;
  }

  export interface LessPluginManager {
    addFileManager(fm: AbstractFileManager): void;
  }

  export interface LessPlugin {
    install(less: typeof Less, pluginManager: LessPluginManager): void;
    minVersion?: [number, number, number];
  }

  const Less: {
    render(input: string, options?: LessRenderOptions): Promise<LessRenderOutput>;
    AbstractFileManager: typeof AbstractFileManager;
  };

  export default Less;
}

declare module 'less/lib/less/index.js' {
  import type Less from 'less';
  export default function createLess(
    env: object,
    managers: unknown[],
    version: string,
  ): typeof Less;
}
declare module 'less/lib/less/default-options.js' {
  export default function defaultOptions(): object;
}
