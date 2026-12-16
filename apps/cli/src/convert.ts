import path from 'node:path';
import { Argument, Option, type Command } from 'commander';
import {
  CompilerInternalError,
  CONVERT_KINDS,
  ConvertInputError,
  sha256,
  VfsSecurityError,
  type CompileOptions,
  type ConvertArtifact,
  type ConvertDepsMode,
  type ConvertEmit,
  type ConvertEnvelope,
  type ConvertJsonRole,
  type ConvertKind,
  type Diagnostic,
} from '@weapp-convertor/core';
import {
  convertPath,
  createNodeCache,
  Workspace,
  OutputScopeError,
  reportWithConflicts,
  writeResult,
  type ConvertPathResult,
  type WriteSummary,
} from '@weapp-convertor/node';
import { errorDiagnostic, workspaceDir } from './workspace.js';

export interface ConvertFlags {
  root?: string;
  template?: string;
  emit?: ConvertEmit;
  deps?: ConvertDepsMode;
  part?: string;
  role?: ConvertJsonRole;
  output?: string;
  dryRun?: boolean;
  force?: boolean;
  format?: 'text' | 'json';
  cache?: boolean;
  config?: string;
  strict?: boolean;
  stateMode?: CompileOptions['stateMode'];
  target?: CompileOptions['target'];
  rpxMode?: CompileOptions['rpxMode'];
  fixedWidth?: number;
  strategy?: CompileOptions['strategy'];
  workspace?: string | boolean;
  unit?: string;
}

type Resolve = (flags: ConvertFlags) => Promise<Partial<CompileOptions>>;

function envelope(partial: Partial<ConvertEnvelope>): ConvertEnvelope {
  return {
    schemaVersion: 1,
    command: 'convert',
    status: 'failed',
    unit: null,
    artifacts: [],
    dependencies: [],
    diagnostics: [],
    tasks: [],
    writeSummary: null,
    ...partial,
  };
}

function inputDiagnostic(error: { code: string; message: string; options?: string[] }): Diagnostic {
  return {
    code: error.code,
    severity: 'error',
    blocking: true,
    message: error.message,
    feature: 'convert.input',
    ...(error.options?.length ? { suggestion: 'Choose one of: ' + error.options.join(', ') } : {}),
    ...(error.options?.length ? { options: error.options } : {}),
  };
}

/** Replaces inline content with the written location so JSON stays small and stable. */
function writtenArtifacts(result: ConvertPathResult): ConvertArtifact[] {
  const written = result.files.filter(
    (f) => !f.path.startsWith('migration/') || result.emit !== 'file',
  );
  return result.artifacts.map((artifact) => {
    if (artifact.emit === 'file') {
      const { content: _content, encoding: _encoding, ...rest } = artifact;
      return rest;
    }
    const file = written.find((f) =>
      artifact.emit === 'fragment'
        ? f.path === 'migration/fragments/' + artifact.part + '.json'
        : f.path === `migration/ir/${result.unit.id.replace(/[^\w.-]+/g, '_')}.json` ||
          (result.unit.kind === 'project' && f.path === 'migration/ir/project.json'),
    );
    const { content: _content, ...rest } = artifact;
    return { ...rest, ...(file ? { path: file.path, sha256: sha256(file.content) } : {}) };
  });
}

function textOutput(result: ConvertPathResult): string {
  const [first] = result.artifacts;
  if (result.artifacts.length === 1 && first) {
    if (first.emit === 'fragment') return (first.content ?? '') + '\n';
    if (first.emit === 'ir') return JSON.stringify(first.content, null, 2) + '\n';
    if (first.encoding === 'utf8') return String(first.content ?? '');
  }
  return (
    JSON.stringify(
      result.artifacts.map((a) =>
        a.emit === 'file' ? { path: a.path, encoding: a.encoding, content: a.content } : a,
      ),
      null,
      2,
    ) + '\n'
  );
}

function summary(result: ConvertPathResult, writeSummary: WriteSummary | null, out?: string) {
  const lines = [
    `Status: ${result.status}`,
    `Unit: ${result.unit.id}`,
    `Artifacts: ${result.artifacts.length}`,
  ];
  if (out) lines.push(`Output: ${path.resolve(out)}`);
  for (const dep of result.dependencies.filter((d) => !d.provided))
    lines.push(`  needs ${dep.kind} ${dep.unit ?? dep.source ?? dep.targets.join(', ')}`);
  for (const d of result.diagnostics) {
    const loc = d.span ? `${d.span.file}:${d.span.start}` : 'global';
    lines.push(`  [${d.severity.toUpperCase()}] ${d.code} (${loc}): ${d.message}`);
  }
  for (const t of result.tasks) lines.push(`  task ${t.id}: ${t.message}`);
  if (writeSummary)
    for (const [action, names] of Object.entries(writeSummary))
      for (const name of names as string[]) lines.push(`  ${action}  ${name}`);
  return lines.join('\n') + '\n';
}

export function registerConvert(
  program: Command,
  resolveOptions: Resolve,
  setExit: (code: number) => void,
): void {
  program
    .command('convert')
    .description('Convert one file, component, page or other unit without a whole-project write')
    .addArgument(new Argument('<kind>', 'Unit kind: ' + CONVERT_KINDS.join(' | ')))
    .addArgument(new Argument('<input>', 'Input path, relative to --root when given'))
    .option('--root <dir>', 'MiniProgram root used for context and to resolve inputs')
    .option('--template <file>', 'Template used to match a wxss input')
    .addOption(new Option('--emit <kind>', 'Delivered form').choices(['file', 'fragment', 'ir']))
    .addOption(
      new Option('--deps <mode>', 'List local dependencies or convert them too').choices([
        'report',
        'include',
      ]),
    )
    .option('--part <path>', 'Generated file to take a fragment from')
    .addOption(
      new Option('--role <role>', 'Role of a json input').choices([
        'app',
        'page',
        'component',
        'data',
      ]),
    )
    .option('-o, --output <dir>', 'Write the candidate to a separate directory')
    .option('--workspace [dir]', 'Store the candidate in the migration workspace of a host app')
    .option('--unit <id>', 'Workspace unit the candidate belongs to, for a renamed entry')
    .option('--dry-run', 'Plan the write without modifying disk')
    .option('--force', 'Backup and overwrite manually modified candidate files')
    .addOption(
      new Option('--format <fmt>', 'Output format').choices(['text', 'json']).default('text'),
    )
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--strict', 'Fail on any blocking diagnostic')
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
    .action(async (kind: string, input: string, flags: ConvertFlags) => {
      try {
        await action(kind, input, flags);
      } catch (error) {
        // JSON callers always receive one envelope, even for configuration or internal errors.
        const internal = error instanceof CompilerInternalError;
        if (flags.format !== 'json') throw error;
        setExit(internal ? 3 : 2);
        process.stdout.write(
          JSON.stringify(
            envelope({
              diagnostics: [
                {
                  code: internal ? 'MP9001' : 'MP5004',
                  severity: 'error',
                  blocking: true,
                  feature: internal ? 'internal' : 'convert.options',
                  message: error instanceof Error ? error.message : String(error),
                },
              ],
            }),
            null,
            2,
          ) + '\n',
        );
      }
    });

  /** Stores the conversion as a workspace candidate. Host files are never written. */
  async function convertIntoWorkspace(kind: ConvertKind, input: string, flags: ConvertFlags) {
    const json = flags.format === 'json';
    try {
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const options = await resolveOptions(flags);
      if (flags.cache !== false) options.cache = createNodeCache();
      const { result, candidate, unit, reused } = await ws.convert(kind, input, options, {
        ...(flags.emit ? { emit: flags.emit } : {}),
        ...(flags.deps ? { deps: flags.deps } : {}),
        ...(flags.template ? { template: flags.template } : {}),
        ...(flags.part ? { part: flags.part } : {}),
        ...(flags.role ? { role: flags.role } : {}),
        ...(flags.unit ? { unit: flags.unit } : {}),
      });
      setExit(result.status === 'success' ? 0 : 1);
      if (json) {
        process.stdout.write(
          JSON.stringify(
            envelope({
              status: result.status,
              unit: result.unit,
              emit: result.emit,
              deps: result.deps,
              // Candidates live in the object store, so their content is returned inline.
              artifacts: result.artifacts,
              dependencies: result.dependencies,
              diagnostics: result.diagnostics,
              tasks: result.tasks,
              ...({
                candidate: candidate
                  ? {
                      id: candidate.id,
                      unitId: candidate.unitId,
                      parent: candidate.parent,
                      reused,
                      progress: unit?.progress,
                      files: candidate.files,
                    }
                  : null,
              } as object),
            }),
            null,
            2,
          ) + '\n',
        );
        return;
      }
      process.stdout.write(
        summary(result, null) +
          (candidate
            ? `Candidate: ${candidate.id}${reused ? ' (unchanged)' : ''} for ${candidate.unitId}, parent ${candidate.parent ?? 'none'}\n`
            : 'No candidate stored\n'),
      );
    } catch (error) {
      const { exit, diagnostic } = errorDiagnostic(error);
      if (exit === 3 && !json) throw error;
      setExit(exit);
      if (json)
        process.stdout.write(
          JSON.stringify(envelope({ diagnostics: [diagnostic] }), null, 2) + '\n',
        );
      else process.stderr.write(`${diagnostic.code}: ${diagnostic.message}\n`);
    }
  }

  async function action(kind: string, input: string, flags: ConvertFlags) {
    const json = flags.format === 'json';
    const fail = (code: number, diagnostic: Diagnostic, unit: ConvertEnvelope['unit'] = null) => {
      setExit(code);
      if (json)
        process.stdout.write(
          JSON.stringify(envelope({ unit, diagnostics: [diagnostic] }), null, 2) + '\n',
        );
      else process.stderr.write(`${diagnostic.code}: ${diagnostic.message}\n`);
    };
    const usage = (message: string, options: string[] = []) =>
      fail(2, inputDiagnostic({ code: 'MP5004', message, options }));

    if (!(CONVERT_KINDS as readonly string[]).includes(kind))
      return usage(`Unknown kind "${kind}"`, [...CONVERT_KINDS]);
    if ((flags.dryRun || flags.force) && !flags.output)
      return usage('--dry-run and --force require -o');
    if (flags.template && kind !== 'wxss') return usage('--template only applies to wxss');
    if (flags.role && kind !== 'json') return usage('--role only applies to json');
    if (flags.workspace && (flags.output || flags.root || flags.dryRun || flags.force))
      return usage('--workspace cannot be combined with -o, --root, --dry-run or --force');
    if (flags.unit && !flags.workspace) return usage('--unit requires --workspace');
    if (flags.workspace) return convertIntoWorkspace(kind as ConvertKind, input, flags);

    const options = await resolveOptions(flags);
    const cache = flags.cache === false || flags.dryRun ? undefined : createNodeCache();
    if (cache) options.cache = cache;

    let result: ConvertPathResult;
    try {
      result = await convertPath(kind as ConvertKind, input, options, {
        ...(flags.root ? { root: flags.root } : {}),
        ...(flags.emit ? { emit: flags.emit } : {}),
        ...(flags.deps ? { deps: flags.deps } : {}),
        ...(flags.template ? { template: flags.template } : {}),
        ...(flags.part ? { part: flags.part } : {}),
        ...(flags.role ? { role: flags.role } : {}),
      });
    } catch (error) {
      if (error instanceof ConvertInputError || error instanceof VfsSecurityError)
        return fail(
          2,
          inputDiagnostic(error as ConvertInputError),
          error instanceof ConvertInputError ? (error.unit ?? null) : null,
        );
      throw error;
    }

    let writeSummary: WriteSummary | null = null;
    if (flags.output && result.status !== 'failed') {
      try {
        writeSummary = await writeResult(result, flags.output, {
          ...(flags.force !== undefined ? { force: flags.force } : {}),
          ...(flags.dryRun !== undefined ? { dryRun: flags.dryRun } : {}),
          // A URL input reads no local directory, so there is nothing to overlap.
          ...(/^https?:\/\//i.test(input) ? {} : { inputRoot: result.rootDir }),
        });
      } catch (error) {
        if (!(error instanceof OutputScopeError) && !(error instanceof VfsSecurityError))
          throw error;
        return fail(
          2,
          { ...inputDiagnostic(error as OutputScopeError), feature: 'output.scope' },
          result.unit,
        );
      }
    }
    const conflicts = writeSummary?.conflicts ?? [];
    const status = result.status === 'success' && conflicts.length ? 'partial' : result.status;
    const tasks = conflicts.length
      ? reportWithConflicts(result.report, conflicts).tasks
      : result.tasks;
    setExit(status === 'success' ? 0 : 1);

    if (json) {
      process.stdout.write(
        JSON.stringify(
          envelope({
            status,
            unit: result.unit,
            emit: result.emit,
            deps: result.deps,
            artifacts: flags.output ? writtenArtifacts(result) : result.artifacts,
            dependencies: result.dependencies,
            diagnostics: result.diagnostics,
            tasks,
            writeSummary,
          }),
          null,
          2,
        ) + '\n',
      );
      return;
    }
    if (flags.output || status === 'failed') {
      process.stdout.write(summary({ ...result, status, tasks }, writeSummary, flags.output));
      return;
    }
    process.stdout.write(textOutput(result));
    if (result.diagnostics.length || result.tasks.length)
      process.stderr.write(summary(result, null));
  }
}
