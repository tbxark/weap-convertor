import {
  DiagnosticCodes,
  normalizePosixPath,
  type CompilationContext,
} from '@weapp-convertor/core';

export const STYLE_EXTENSIONS = ['.wxss', '.css', '.less', '.scss', '.sass'] as const;

export async function discoverStyleEntry(
  basePosixPathWithoutExt: string,
  ctx: CompilationContext,
): Promise<{ path: string; content: string } | null> {
  const normBase = normalizePosixPath(basePosixPathWithoutExt);
  const explicit = ctx.options.styles?.entries?.[normBase];
  if (explicit) {
    const normExplicit = normalizePosixPath(explicit);
    if (await ctx.fs.exists(normExplicit)) {
      return { path: normExplicit, content: await ctx.fs.readText(normExplicit) };
    }
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNRESOLVED_IMPORT,
      severity: 'error',
      message: `Explicit style entry "${normExplicit}" for "${normBase}" does not exist`,
      span: { file: normExplicit, start: 0, end: 0 },
      feature: 'style.entry',
      blocking: true,
    });
    return null;
  }

  const found: string[] = [];
  for (const ext of new Set([...STYLE_EXTENSIONS, ...ctx.preprocessors.keys()])) {
    const candidate = `${normBase}${ext}`;
    if (await ctx.fs.exists(candidate)) {
      found.push(candidate);
    }
  }

  if (found.length === 0) return null;
  if (found.length > 1) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.STYLE_MULTI_ENTRY_CONFLICT,
      severity: 'error',
      message: `Multiple style files found for "${normBase}": ${found.join(', ')}. Specify explicit styles.entries in config.`,
      span: { file: found[0]!, start: 0, end: 0 },
      suggestion:
        'Configure styles.entries to choose either source (Less/Sass) or compiled (WXSS) file',
      feature: 'style.entry',
      blocking: true,
    });
    return null;
  }

  const entryPath = found[0]!;
  return { path: entryPath, content: await ctx.fs.readText(entryPath) };
}
