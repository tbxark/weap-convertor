import fs from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import {
  COMPILER_VERSION,
  CompilerInternalError,
  ConfigFileSchema,
  VfsSecurityError,
  type CompileOptions,
  type CompileResult,
} from '@weapp-convertor/core';
import {
  compileDirectory,
  inspectDirectory,
  watchDirectory,
  writeResult,
} from '@weapp-convertor/node';
import { startCompilerServer } from './serve.js';

export interface CliFlags {
  output?: string;
  config?: string;
  migration?: CompileOptions['migration'];
  mode?: CompileOptions['mode'];
  stateMode?: CompileOptions['stateMode'];
  target?: CompileOptions['target'];
  profile?: CompileOptions['profile'];
  rpxMode?: CompileOptions['rpxMode'];
  fixedWidth?: number;
  format?: 'text' | 'json';
  emitIr?: boolean;
  dryRun?: boolean;
  force?: boolean;
  tier1?: boolean;
}

async function loadConfigFile(configPath: string | undefined): Promise<Partial<CompileOptions>> {
  if (!configPath) return {};
  const raw = await fs.readFile(path.resolve(configPath), 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  return ConfigFileSchema.parse(parsed) as Partial<CompileOptions>;
}

function mergeCliOptions(
  fileCfg: Partial<CompileOptions>,
  flags: CliFlags,
): Partial<CompileOptions> {
  return {
    ...fileCfg,
    ...(flags.migration !== undefined ? { migration: flags.migration } : {}),
    ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
    ...(flags.stateMode !== undefined ? { stateMode: flags.stateMode } : {}),
    ...(flags.target !== undefined ? { target: flags.target } : {}),
    ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
    ...(flags.rpxMode !== undefined ? { rpxMode: flags.rpxMode } : {}),
    ...(flags.fixedWidth !== undefined ? { fixedWidth: flags.fixedWidth } : {}),
    ...(flags.emitIr !== undefined ? { emitIR: flags.emitIr } : {}),
    ...(flags.tier1 !== undefined ? { tier1: flags.tier1 } : {}),
  };
}

function formatTextSummary(result: CompileResult, outputDir?: string): string {
  const lines: string[] = [
    `Status: ${result.status}`,
    `Files: ${result.files.length}`,
    `Diagnostics: ${result.manifest.diagnosticCounts.error} error(s), ${result.manifest.diagnosticCounts.warning} warning(s)`,
  ];
  if (outputDir) lines.push(`Output: ${path.resolve(outputDir)}`);
  for (const d of result.diagnostics) {
    const loc = d.span ? `${d.span.file}:${d.span.start}` : 'global';
    lines.push(`  [${d.severity.toUpperCase()}] ${d.code} (${loc}): ${d.message}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runCli(argv: string[]): Promise<number> {
  let exitCode = 0;

  const program = new Command();
  program
    .name('weapp-convertor')
    .description(
      'Convert WeChat MiniProgram code to multiple target platforms (default: react-native)',
    )
    .version(COMPILER_VERSION)
    .exitOverride();

  program
    .command('compile <input>')
    .description('Compile a WXML view, component directory, or MiniProgram project')
    .requiredOption('-o, --output <dir>', 'Output directory')
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--migration <mode>', 'Migration mode: view | component | project')
    .option('--mode <strictness>', 'Strictness: strict | best-effort')
    .option('--state-mode <mode>', 'State lowering: auto | hooks | store')
    .option('-t, --target <target>', 'Target platform backend (default: react-native)')
    .option('--profile <profile>', 'Target profile: expo | bare | integration')
    .option('--rpx-mode <mode>', 'RPX mode: responsive | fixed | prop')
    .option('--fixed-width <px>', 'Fixed width in px when --rpx-mode fixed', Number)
    .option('--format <fmt>', 'Output format: text | json', 'text')
    .option('--emit-ir', 'Emit serialized IR files under migration/ir/')
    .option(
      '--tier1',
      'Enable official opt-in Tier 1 React Native native adapters (MMKV, picker, slider, location, media, clipboard, network)',
    )
    .option('--dry-run', 'Analyze and plan writes without modifying disk')
    .option('--force', 'Backup and overwrite manually modified generated files')
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      const result = await compileDirectory(inputPath, opts);

      const writeSummary =
        result.status !== 'failed' && flags.output
          ? await writeResult(result, flags.output, {
              ...(flags.force !== undefined ? { force: flags.force } : {}),
              ...(flags.dryRun !== undefined ? { dryRun: flags.dryRun } : {}),
              inputRoot: inputPath,
            })
          : null;

      if (flags.format === 'json') {
        process.stdout.write(
          `${JSON.stringify({ status: result.status, diagnostics: result.diagnostics, manifest: result.manifest, writeSummary }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(formatTextSummary(result, flags.output));
      }

      exitCode = result.status === 'success' ? 0 : 1;
    });

  program
    .command('inspect <input>')
    .description('Inspect compatibility and diagnostics without writing output')
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--migration <mode>', 'Migration mode: view | component | project')
    .option('--mode <strictness>', 'Strictness: strict | best-effort')
    .option('--state-mode <mode>', 'State lowering: auto | hooks | store')
    .option('-t, --target <target>', 'Target platform backend (default: react-native)')
    .option('--profile <profile>', 'Target profile: expo | bare | integration')
    .option('--tier1', 'Enable official opt-in Tier 1 React Native native adapters')
    .option('--format <fmt>', 'Output format: text | json', 'text')
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      const { result, hasBlockers } = await inspectDirectory(inputPath, opts);

      if (flags.format === 'json') {
        process.stdout.write(
          `${JSON.stringify({ status: result.status, hasBlockers, diagnostics: result.diagnostics, manifest: result.manifest }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(formatTextSummary(result));
      }

      exitCode = hasBlockers || result.status !== 'success' ? 1 : 0;
    });

  program
    .command('watch <input>')
    .description('Watch MiniProgram source directory and recompile on changes')
    .requiredOption('-o, --output <dir>', 'Output directory')
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--migration <mode>', 'Migration mode: view | component | project')
    .option('--mode <strictness>', 'Strictness: strict | best-effort')
    .option('--state-mode <mode>', 'State lowering: auto | hooks | store')
    .option('--profile <profile>', 'Target profile: expo | bare | integration')
    .option('--tier1', 'Enable official opt-in Tier 1 React Native native adapters')
    .option('--force', 'Backup and overwrite manually modified generated files')
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      const controller = watchDirectory(
        inputPath,
        flags.output!,
        opts,
        { ...(flags.force !== undefined ? { force: flags.force } : {}) },
        {
          onSuccess(result, summary) {
            process.stderr.write(
              `[watch] status=${result.status} written=${summary?.written.length ?? 0} errors=${result.manifest.diagnosticCounts.error}\n`,
            );
          },
          onError(err) {
            process.stderr.write(
              `[watch] error: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          },
        },
      );

      await new Promise<void>((resolve) => {
        const stop = () => {
          void controller.close().then(resolve);
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
    });

  program
    .command('serve')
    .description('Start local HTTP compiler service for Playground')
    .option('-p, --port <port>', 'Port to listen on', Number, 4310)
    .option('--token <token>', 'Optional local access token')
    .action(async (flags: { port: number; token?: string }) => {
      const server = startCompilerServer({
        port: flags.port,
        ...(flags.token ? { token: flags.token } : {}),
      });
      await new Promise<void>((resolve) => {
        const stop = () => {
          server.close(() => resolve());
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
    });

  try {
    await program.parseAsync(argv);
    return exitCode;
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: string }).code === 'commander.helpDisplayed'
    ) {
      return 0;
    }
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: string }).code === 'commander.version'
    ) {
      return 0;
    }
    if (err instanceof CompilerInternalError) {
      process.stderr.write(`Internal error: ${err.message}\n`);
      return 3;
    }
    if (err instanceof VfsSecurityError || (err instanceof Error && err.name === 'ZodError')) {
      process.stderr.write(`Configuration/Security error: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`CLI error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}
