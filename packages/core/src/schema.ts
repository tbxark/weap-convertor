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
    capabilities: z
      .record(
        z.string(),
        z.union([z.boolean(), z.object({ provider: z.string().min(1) }).strict()]),
      )
      .optional(),
    miniprogramRoot: z
      .string()
      .min(1)
      .refine((v) => !hasPathTraversal(v) && !/^(?:[a-z]:|[\\/])/i.test(v))
      .optional(),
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
} = {
  migration: 'view',
  mode: 'best-effort',
  stateMode: 'auto',
  target: 'react-native',
  profile: 'expo',
  designWidth: 750,
  rpxMode: 'responsive',
  pxScale: 1,
  eventMode: 'wxml-subset',
  emitIR: false,
  emitSourceMaps: true,
  ignore: ['**/node_modules/**', '**/dist/**'],
};

export function normalizeCompileOptions(
  partial: Partial<CompileOptions> | undefined,
  defaultMigration: CompileOptions['migration'],
): CompileOptions {
  const overrides = Object.fromEntries(
    Object.entries(partial ?? {}).filter(([, value]) => value !== undefined),
  );
  const merged: CompileOptions = {
    ...DEFAULT_COMPILE_OPTIONS,
    migration: defaultMigration,
    ...overrides,
  };
  const {
    cache: _cache,
    fs: _fs,
    plugins: _plugins,
    targets: _targets,
    signal: _signal,
    ...config
  } = merged;
  ConfigFileSchema.parse(config);
  return merged;
}
