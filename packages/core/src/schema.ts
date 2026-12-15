import { z } from 'zod';
import type { CompileOptions } from './contracts.js';
import { hasPathTraversal } from './path.js';

export const MigrationModeSchema = z.enum(['view', 'component', 'project']);
export const StrictnessSchema = z.enum(['strict', 'best-effort']);
export const StateModeSchema = z.enum(['auto', 'hooks', 'store']);
export const TargetPlatformSchema = z.string().min(1);
export const TargetProfileSchema = z.enum(['expo', 'bare', 'integration']);
export const RpxModeSchema = z.enum(['responsive', 'fixed', 'prop']);
export const EventModeSchema = z.enum(['wxml-subset', 'native']);

export const StylesConfigSchema = z
  .object({
    entries: z
      .record(z.string(), z.string())
      .optional()
      .refine(
        (entries) => {
          if (!entries) return true;
          return Object.values(entries).every((v) => !hasPathTraversal(v) && !v.startsWith('/'));
        },
        { message: 'styles.entries paths must remain inside project root' },
      ),
    allowExternalImports: z.literal(false).optional(),
  })
  .strict();

export const ConfigFileSchema = z
  .object({
    migration: MigrationModeSchema.optional(),
    mode: StrictnessSchema.optional(),
    stateMode: StateModeSchema.optional(),
    target: TargetPlatformSchema.optional(),
    profile: TargetProfileSchema.optional(),
    designWidth: z.number().positive().finite().optional(),
    rpxMode: RpxModeSchema.optional(),
    fixedWidth: z.number().positive().finite().optional(),
    pxScale: z.number().positive().finite().optional(),
    eventMode: EventModeSchema.optional(),
    emitIR: z.boolean().optional(),
    emitSourceMaps: z.boolean().optional(),
    tier1: z.boolean().optional(),
    resolveAlias: z.record(z.string(), z.string()).optional(),
    styles: StylesConfigSchema.optional(),
    ignore: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.rpxMode === 'fixed' && (val.fixedWidth === undefined || val.fixedWidth <= 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fixedWidth'],
        message: 'fixedWidth must be a positive number when rpxMode is "fixed"',
      });
    }
  });

export type ValidatedConfig = z.infer<typeof ConfigFileSchema>;

export const DEFAULT_COMPILE_OPTIONS: Omit<
  CompileOptions,
  | 'fs'
  | 'plugins'
  | 'targets'
  | 'fixedWidth'
  | 'styles'
  | 'ignore'
  | 'signal'
  | 'resolveAlias'
  | 'miniprogramRoot'
> & {
  ignore: string[];
  emitIR: boolean;
  emitSourceMaps: boolean;
  tier1: boolean;
} = {
  migration: 'view',
  mode: 'strict',
  stateMode: 'auto',
  target: 'react-native',
  profile: 'expo',
  designWidth: 750,
  rpxMode: 'responsive',
  pxScale: 1,
  eventMode: 'wxml-subset',
  emitIR: false,
  emitSourceMaps: true,
  tier1: false,
  ignore: ['**/node_modules/**', '**/dist/**'],
};

export function normalizeCompileOptions(
  partial: Partial<CompileOptions> | undefined,
  defaultMigration: CompileOptions['migration'],
): CompileOptions {
  const merged: CompileOptions = {
    ...DEFAULT_COMPILE_OPTIONS,
    migration: partial?.migration ?? defaultMigration,
    ...(partial?.mode !== undefined ? { mode: partial.mode } : {}),
    ...(partial?.stateMode !== undefined ? { stateMode: partial.stateMode } : {}),
    ...(partial?.target !== undefined ? { target: partial.target } : {}),
    ...(partial?.profile !== undefined ? { profile: partial.profile } : {}),
    ...(partial?.designWidth !== undefined ? { designWidth: partial.designWidth } : {}),
    ...(partial?.rpxMode !== undefined ? { rpxMode: partial.rpxMode } : {}),
    ...(partial?.fixedWidth !== undefined ? { fixedWidth: partial.fixedWidth } : {}),
    ...(partial?.pxScale !== undefined ? { pxScale: partial.pxScale } : {}),
    ...(partial?.eventMode !== undefined ? { eventMode: partial.eventMode } : {}),
    ...(partial?.emitIR !== undefined ? { emitIR: partial.emitIR } : {}),
    ...(partial?.emitSourceMaps !== undefined ? { emitSourceMaps: partial.emitSourceMaps } : {}),
    ...(partial?.tier1 !== undefined ? { tier1: partial.tier1 } : {}),
    ...(partial?.styles !== undefined ? { styles: partial.styles } : {}),
    ...(partial?.resolveAlias !== undefined ? { resolveAlias: partial.resolveAlias } : {}),
    ...(partial?.miniprogramRoot !== undefined ? { miniprogramRoot: partial.miniprogramRoot } : {}),
    ...(partial?.ignore !== undefined ? { ignore: partial.ignore } : {}),
    ...(partial?.fs !== undefined ? { fs: partial.fs } : {}),
    ...(partial?.plugins !== undefined ? { plugins: partial.plugins } : {}),
    ...(partial?.targets !== undefined ? { targets: partial.targets } : {}),
    ...(partial?.signal !== undefined ? { signal: partial.signal } : {}),
  };

  // Validate serializable subset via Zod
  const serializablePart: Record<string, unknown> = {
    migration: merged.migration,
    mode: merged.mode,
    stateMode: merged.stateMode,
    target: merged.target,
    profile: merged.profile,
    designWidth: merged.designWidth,
    rpxMode: merged.rpxMode,
    pxScale: merged.pxScale,
    eventMode: merged.eventMode,
    emitIR: merged.emitIR,
    emitSourceMaps: merged.emitSourceMaps,
    tier1: Boolean(merged.tier1),
    ignore: merged.ignore,
  };
  if (merged.fixedWidth !== undefined) serializablePart['fixedWidth'] = merged.fixedWidth;
  if (merged.styles !== undefined) serializablePart['styles'] = merged.styles;
  if (merged.resolveAlias !== undefined) serializablePart['resolveAlias'] = merged.resolveAlias;

  ConfigFileSchema.parse(serializablePart);
  return merged;
}
