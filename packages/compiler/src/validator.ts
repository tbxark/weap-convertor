import type { CompilationContext, GeneratedFile, TargetBackend } from '@weapp-convertor/core';

import { checkImports, reactNativeTarget } from '@weapp-convertor/target-react-native';
import { createCompilationContext, normalizeCompileOptions } from '@weapp-convertor/core';

export function validateNativeOutput(files: GeneratedFile[], dependencies: Record<string, string>) {
  const ctx = createCompilationContext(normalizeCompileOptions({}, 'project'));
  validateGeneratedFiles(files, ctx, reactNativeTarget);
  checkImports(files, ctx, new Set(), dependencies);
  return ctx.getDiagnostics();
}

export function validateGeneratedFiles(
  files: readonly GeneratedFile[],
  ctx: CompilationContext,
  targetBackend?: TargetBackend,
): void {
  if (!targetBackend?.validateGeneratedFile) return;
  for (const file of files) {
    targetBackend.validateGeneratedFile(file, ctx);
  }
}
