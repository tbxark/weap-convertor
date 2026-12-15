import type { CompilationContext, GeneratedFile, TargetBackend } from '@weapp-convertor/core';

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
