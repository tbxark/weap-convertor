import fs from 'node:fs/promises';
import path from 'node:path';
import { Command, CommanderError, Option } from 'commander';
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
  createNodeCache,
  verifyProject,
  type VerifyOptions,
  inspectDirectory,
  watchDirectory,
  reportWithConflicts,
  writeResult,
} from '@weapp-convertor/node';

export interface CliFlags {
  output?: string;
  config?: string;
  migration?: CompileOptions['migration'];
  strict?: boolean;
  stateMode?: CompileOptions['stateMode'];
  target?: CompileOptions['target'];
  profile?: CompileOptions['profile'];
  rpxMode?: CompileOptions['rpxMode'];
  fixedWidth?: number;
  format?: 'text' | 'json';
  emitIr?: boolean;
  dryRun?: boolean;
  force?: boolean;
  cache?: boolean;
  verify?: boolean;
  install?: boolean;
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
  return ConfigFileSchema.parse({
    ...fileCfg,
    ...(flags.migration !== undefined ? { migration: flags.migration } : {}),
    ...(flags.strict ? { mode: 'strict' } : {}),
    ...(flags.stateMode !== undefined ? { stateMode: flags.stateMode } : {}),
    ...(flags.target !== undefined ? { target: flags.target } : {}),
    ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
    ...(flags.rpxMode !== undefined ? { rpxMode: flags.rpxMode } : {}),
    ...(flags.fixedWidth !== undefined ? { fixedWidth: flags.fixedWidth } : {}),
    ...(flags.emitIr !== undefined ? { emitIR: flags.emitIr } : {}),
  }) as Partial<CompileOptions>;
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

function withCompileOptions(command: Command): Command {
  return command
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--migration <mode>', 'Migration mode: view | component | project')
    .option('--strict', 'Reject unresolved migration tasks')
    .option('--no-cache', 'Disable stage cache')
    .option('--state-mode <mode>', 'State lowering: auto | hooks | store')
    .option('-t, --target <target>', 'Target platform backend (default: react-native)')
    .option('--profile <profile>', 'Target profile: expo | bare | integration')
    .option('--rpx-mode <mode>', 'RPX mode: responsive | fixed | prop')
    .option('--fixed-width <px>', 'Fixed width in px when --rpx-mode fixed', Number)

    .option('--emit-ir', 'Emit serialized IR files under migration/ir/');
}

async function waitForShutdown(close: () => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void close().then(resolve, reject);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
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

  withCompileOptions(
    program
      .command('compile <input>')
      .description('Compile a WXML view, component directory, or MiniProgram project')
      .requiredOption('-o, --output <dir>', 'Output directory'),
  )
    .addOption(
      new Option('--format <fmt>', 'Output format').choices(['text', 'json']).default('text'),
    )
    .option('--verify', 'Verify the output after writing it')
    .option('--install', 'Install output dependencies during verification')
    .option('--dry-run', 'Analyze and plan writes without modifying disk')
    .option('--force', 'Backup and overwrite manually modified generated files')
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      if (flags.install && !flags.verify) throw new Error('--install requires --verify');
      if (flags.verify && flags.dryRun) throw new Error('--verify conflicts with --dry-run');
      const cache = flags.cache === false || flags.dryRun ? undefined : createNodeCache();
      if (cache) opts.cache = cache;
      const result = await compileDirectory(inputPath, opts);

      const writeSummary =
        result.status !== 'failed' && flags.output
          ? await writeResult(result, flags.output, {
              ...(flags.force !== undefined ? { force: flags.force } : {}),
              ...(flags.dryRun !== undefined ? { dryRun: flags.dryRun } : {}),
              inputRoot: inputPath,
            })
          : null;

      const conflicts = writeSummary?.conflicts.length ?? 0;
      const verification =
        writeSummary && flags.verify && !conflicts
          ? await verifyProject(flags.output!, { install: !!flags.install, strict: !!flags.strict })
          : undefined;
      const report = reportWithConflicts(result.report, writeSummary?.conflicts ?? []);
      if (verification) report.checks = verification.checks;
      const status =
        result.status === 'success' && (conflicts || verification?.ok === false)
          ? 'partial'
          : result.status;
      if (flags.format === 'json') {
        process.stdout.write(
          `${JSON.stringify({ status, diagnostics: result.diagnostics, manifest: result.manifest, report, writeSummary, verification, cache: await cache?.stats() }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(formatTextSummary({ ...result, status }, flags.output));
        if (writeSummary && flags.dryRun) {
          for (const [action, names] of Object.entries(writeSummary))
            for (const name of names) process.stdout.write('  ' + action + '  ' + name + '\n');
        }
        if (conflicts)
          process.stdout.write(
            'Review migration/conflicts/ for ' + writeSummary!.conflicts.join(', ') + '\n',
          );
        if (verification) process.stdout.write(JSON.stringify(verification, null, 2) + '\n');
      }

      exitCode = status === 'success' ? 0 : 1;
    });

  withCompileOptions(
    program
      .command('inspect <input>')
      .description('Inspect compatibility and diagnostics without writing output'),
  )
    .addOption(
      new Option('--format <fmt>', 'Output format').choices(['text', 'json']).default('text'),
    )
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      const { result, hasBlockers } = await inspectDirectory(inputPath, opts);

      if (flags.format === 'json') {
        process.stdout.write(
          `${JSON.stringify({ status: result.status, hasBlockers, diagnostics: result.diagnostics, manifest: result.manifest, report: result.report }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(formatTextSummary(result));
      }

      exitCode = hasBlockers || result.status !== 'success' ? 1 : 0;
    });

  withCompileOptions(
    program
      .command('watch <input>')
      .description('Watch MiniProgram source directory and recompile on changes')
      .requiredOption('-o, --output <dir>', 'Output directory'),
  )
    .option('--force', 'Backup and overwrite manually modified generated files')
    .action(async (inputPath: string, flags: CliFlags) => {
      const fileCfg = await loadConfigFile(flags.config);
      const opts = mergeCliOptions(fileCfg, flags);
      if (flags.cache !== false) opts.cache = createNodeCache();
      const controller = watchDirectory(
        inputPath,
        flags.output!,
        opts,
        { ...(flags.force !== undefined ? { force: flags.force } : {}) },
        {
          onSuccess(result, summary) {
            process.stderr.write(
              `[watch] status=${result.status} conflicts=${summary?.conflicts.length ?? 0} written=${summary?.written.length ?? 0} errors=${result.manifest.diagnosticCounts.error}\n`,
            );
          },
          onError(err) {
            process.stderr.write(
              `[watch] error: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          },
        },
      );

      await waitForShutdown(() => controller.close());
    });

  program
    .command('verify <directory>')
    .option('--install', 'Install dependencies first')
    .option('--strict', 'Require all project checks and no blockers')
    .addOption(new Option('--platform <name>').choices(['ios', 'android']))
    .action(async (directory: string, opts: VerifyOptions) => {
      const result = await verifyProject(directory, opts);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      exitCode = result.ok ? 0 : 1;
    });
  const cache = program.command('cache');
  for (const action of ['clean', 'stats']) {
    cache.command(action).action(async () => {
      process.stdout.write(
        JSON.stringify(await createNodeCache().stats(action === 'clean'), null, 2) + '\n',
      );
    });
  }
  try {
    await program.parseAsync(argv);
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode === 0 ? 0 : 2;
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
