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
  OutputScopeError,
  watchDirectory,
  type WriteSummary,
  reportWithConflicts,
  writeResult,
} from '@weapp-convertor/node';
import { registerConvert } from './convert.js';
import { registerWorkspace } from './workspace.js';

export interface CliFlags {
  output?: string;
  config?: string;
  migration?: CompileOptions['migration'];
  strict?: boolean;
  stateMode?: CompileOptions['stateMode'];
  target?: CompileOptions['target'];
  rpxMode?: CompileOptions['rpxMode'];
  fixedWidth?: number;
  strategy?: CompileOptions['strategy'];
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
    ...(flags.rpxMode !== undefined ? { rpxMode: flags.rpxMode } : {}),
    ...(flags.fixedWidth !== undefined ? { fixedWidth: flags.fixedWidth } : {}),
    ...(flags.strategy !== undefined ? { strategy: flags.strategy } : {}),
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
    .option('--rpx-mode <mode>', 'RPX mode: responsive | fixed | prop')
    .option('--fixed-width <px>', 'Fixed width in px when --rpx-mode fixed', Number)
    .addOption(
      new Option(
        '--strategy <strategy>',
        'compat Runtime or native React Navigation output',
      ).choices(['compat', 'native']),
    )

    .option('--emit-ir', 'Emit serialized IR files under migration/ir/');
}

async function waitForShutdown(close: () => Promise<void>, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener('abort', stop);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void close().then(resolve, reject);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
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

      let writeSummary: WriteSummary | null = null;
      if (result.status !== 'failed' && flags.output) {
        try {
          writeSummary = await writeResult(result, flags.output, {
            ...(flags.force !== undefined ? { force: flags.force } : {}),
            ...(flags.dryRun !== undefined ? { dryRun: flags.dryRun } : {}),
            inputRoot: inputPath,
          });
        } catch (error) {
          if (!(error instanceof OutputScopeError)) throw error;
          exitCode = 2;
          if (flags.format === 'json') {
            const diagnostic = {
              code: error.code,
              message: error.message,
              severity: 'error',
              blocking: true,
            };
            const diagnostics = [...result.diagnostics, diagnostic];
            process.stdout.write(
              JSON.stringify({
                status: 'failed',
                diagnostics,
                report: { ...result.report, diagnostics },
                writeSummary: null,
              }) + '\n',
            );
          } else {
            process.stderr.write(`${error.code}: ${error.message}\n`);
          }
          return;
        }
      }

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
      const shutdown = new AbortController();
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
            if (err instanceof OutputScopeError) {
              process.stderr.write(`[watch] ${err.code}: ${err.message}\n`);
              exitCode = 2;
              shutdown.abort();
              return;
            }
            process.stderr.write(
              `[watch] error: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          },
        },
      );

      await waitForShutdown(() => controller.close(), shutdown.signal);
    });

  registerConvert(
    program,
    async (flags) => mergeCliOptions(await loadConfigFile(flags.config), flags),
    (code) => {
      exitCode = code;
    },
  );

  registerWorkspace(
    program,
    async (flags) => mergeCliOptions(await loadConfigFile(flags.config), flags),
    (code) => {
      exitCode = code;
    },
  );

  program
    .command('verify <directory>')
    .description('Run project checks on a generated project and update migration/report.json')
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
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) return 0;
      // convert promises a single JSON document on stdout even for rejected arguments.
      const args = argv.slice(2);
      const format = args[args.indexOf('--format') + 1];
      const command = args[0] ?? '';
      if (
        ['convert', 'init', 'plan', 'diff', 'accept', 'status', 'changes'].includes(command) &&
        (format === 'json' || args.includes('--format=json'))
      )
        process.stdout.write(
          JSON.stringify(
            {
              schemaVersion: 1,
              command,
              status: 'failed',
              ...(command === 'convert'
                ? { unit: null, artifacts: [], dependencies: [], tasks: [], writeSummary: null }
                : {}),
              diagnostics: [
                {
                  code: 'MP5004',
                  severity: 'error',
                  blocking: true,
                  feature: command === 'convert' ? 'convert.options' : 'workspace.options',
                  message: err.message,
                },
              ],
            },
            null,
            2,
          ) + '\n',
        );
      return 2;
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
