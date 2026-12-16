import fs from 'node:fs/promises';
import path from 'node:path';
import { Option, type Command } from 'commander';
import { z } from 'zod';
import {
  CompilerInternalError,
  ConvertInputError,
  VfsSecurityError,
  type CompileOptions,
  type Diagnostic,
} from '@weapp-convertor/core';
import {
  initWorkspace,
  planWorkspace,
  Workspace,
  WorkspaceError,
  type ChecksFile,
  type MappingFile,
} from '@weapp-convertor/node';

export interface WorkspaceFlags {
  workspace?: string | boolean;
  format?: 'text' | 'json';
  config?: string;
  strict?: boolean;
  stateMode?: CompileOptions['stateMode'];
  target?: CompileOptions['target'];
  rpxMode?: CompileOptions['rpxMode'];
  fixedWidth?: number;
  strategy?: CompileOptions['strategy'];
}

type Resolve = (flags: WorkspaceFlags) => Promise<Partial<CompileOptions>>;

const MappingSchema = z.strictObject({
  unitId: z.string().min(1),
  files: z.array(
    z.strictObject({
      generated: z.string().min(1),
      targets: z.array(z.string().min(1)).optional(),
      disposition: z.literal('omitted').optional(),
      reason: z.string().optional(),
    }),
  ),
});

const CheckStatusSchema = z.enum(['PASS', 'FAIL', 'NOT RUN']);
const ChecksSchema = z.strictObject({
  checks: z.record(z.string(), CheckStatusSchema).optional(),
  evidence: z.array(z.string()).optional(),
  resolved: z.array(z.strictObject({ task: z.string(), evidence: z.string() })).optional(),
  targetHashes: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
});

/** Resolves `--workspace` given with or without a directory. */
export function workspaceDir(value: string | boolean | undefined): string {
  return typeof value === 'string' ? value : '.';
}

export function workspaceEnvelope(command: string, body: Record<string, unknown>) {
  return { schemaVersion: 1, command, status: 'success', ...body, diagnostics: [] };
}

export function errorDiagnostic(error: unknown): { exit: number; diagnostic: Diagnostic } {
  if (
    error instanceof WorkspaceError ||
    error instanceof ConvertInputError ||
    error instanceof VfsSecurityError
  ) {
    const options = (error as WorkspaceError).options ?? [];
    return {
      exit: 2,
      diagnostic: {
        code: (error as WorkspaceError).code,
        severity: 'error',
        blocking: true,
        feature: 'workspace',
        message: error.message,
        ...(options.length ? { options } : {}),
      },
    };
  }
  const internal = error instanceof CompilerInternalError;
  return {
    exit: internal ? 3 : 2,
    diagnostic: {
      code: internal ? 'MP9001' : 'MP5004',
      severity: 'error',
      blocking: true,
      feature: internal ? 'internal' : 'workspace.options',
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

async function readJsonFile<T>(file: string, schema: z.ZodType<T>, label: string): Promise<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
  } catch (error) {
    throw new WorkspaceError(`Cannot read ${label} ${file}: ${String(error)}`, 'MP5004');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new WorkspaceError(
      `Invalid ${label} ${file}`,
      'MP5004',
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  return parsed.data;
}

const lines = (...items: (string | false | undefined)[]) =>
  items.filter((l): l is string => typeof l === 'string').join('\n') + '\n';

function withFormat(command: Command): Command {
  return command.addOption(
    new Option('--format <fmt>', 'Output format').choices(['text', 'json']).default('text'),
  );
}

function withOptions(command: Command): Command {
  return command
    .option('-c, --config <file>', 'Path to JSON config file')
    .option('--strict', 'Fail on any blocking diagnostic')
    .option('--state-mode <mode>', 'State lowering: auto | hooks | store')
    .option('-t, --target <target>', 'Target platform backend (default: react-native)')
    .option('--rpx-mode <mode>', 'RPX mode: responsive | fixed | prop')
    .option('--fixed-width <px>', 'Fixed width in px when --rpx-mode fixed', Number)
    .addOption(
      new Option(
        '--strategy <strategy>',
        'compat Runtime or native React Navigation output',
      ).choices(['compat', 'native']),
    );
}

export function registerWorkspace(
  program: Command,
  resolveOptions: Resolve,
  setExit: (code: number) => void,
): void {
  /** Runs a command and prints one JSON document or a text rendering, mapping errors to exits. */
  const run =
    <A extends unknown[]>(
      command: string,
      task: (
        ...args: [...A, WorkspaceFlags]
      ) => Promise<{ exit?: number; body: Record<string, unknown>; text: string }>,
    ) =>
    async (...args: unknown[]) => {
      const flags = args[args.length - 2] as WorkspaceFlags;
      const json = flags.format === 'json';
      try {
        const {
          exit = 0,
          body,
          text,
        } = await task(...(args.slice(0, -1) as [...A, WorkspaceFlags]));
        setExit(exit);
        process.stdout.write(
          json
            ? JSON.stringify(
                { ...workspaceEnvelope(command, body), ...(exit ? { status: 'partial' } : {}) },
                null,
                2,
              ) + '\n'
            : text,
        );
      } catch (error) {
        const { exit, diagnostic } = errorDiagnostic(error);
        setExit(exit);
        if (json)
          process.stdout.write(
            JSON.stringify(
              { schemaVersion: 1, command, status: 'failed', diagnostics: [diagnostic] },
              null,
              2,
            ) + '\n',
          );
        else
          process.stderr.write(
            `${diagnostic.code}: ${diagnostic.message}\n` +
              (diagnostic.options ?? []).map((o) => `  ${o}\n`).join(''),
          );
      }
    };

  withOptions(
    withFormat(
      program
        .command('init <miniprogram>')
        .description('Create a migration workspace that tracks units integrated into a host app')
        .requiredOption('-o, --output <dir>', 'Host app directory')
        .addOption(
          new Option('--host <kind>', 'Existing host app or a new Expo shell')
            .choices(['existing', 'expo'])
            .default('existing'),
        ),
    ),
  ).action(
    run<[string]>('init', async (source, flags) => {
      const { output, host } = flags as WorkspaceFlags & {
        output: string;
        host: 'existing' | 'expo';
      };
      const compileOptions = await resolveOptions(flags);
      const { workspace, created, files } = await initWorkspace(source, output, {
        host,
        compileOptions,
      });
      const body = {
        created,
        targetRoot: workspace.targetRoot,
        sourceRoot: workspace.sourceRoot,
        host: workspace.config.host,
        files,
      };
      return {
        body,
        text: lines(
          created ? 'Created workspace' : 'Workspace already initialized',
          `  host:   ${workspace.targetRoot} (${workspace.config.host})`,
          `  source: ${workspace.sourceRoot}`,
          ...files.map((f) => `  wrote  ${f}`),
        ),
      };
    }),
  );

  withOptions(
    withFormat(
      program
        .command('plan')
        .description('List pages and components with dependencies, blockers and batches')
        .option('--workspace [dir]', 'Host app directory with a workspace', '.'),
    ),
  ).action(
    run<[]>('plan', async (flags) => {
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const plan = await planWorkspace(ws, await resolveOptions(flags));
      return {
        body: plan,
        text: lines(
          ...plan.batches.flatMap((batch, i) => [
            `Batch ${i + 1}`,
            ...batch.map((id) => {
              const unit = plan.units.find((u) => u.id === id)!;
              const blockers = unit.blockers.length ? `, ${unit.blockers.length} blockers` : '';
              return `  ${id} [${unit.progress ?? unit.status}${blockers}]`;
            }),
          ]),
          ...plan.shared.map((s) => `Shared ${s.id}: used by ${s.usedBy.join(', ')}`),
        ),
      };
    }),
  );

  withFormat(
    program
      .command('diff <unit>')
      .description('Show a candidate against the accepted baseline and current host targets')
      .option('--workspace [dir]', 'Host app directory with a workspace', '.')
      .option('--candidate <id>', 'Candidate to compare when several are pending'),
  ).action(
    run<[string]>('diff', async (unit, flags) => {
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const diff = await ws.diff(unit, (flags as { candidate?: string }).candidate);
      return {
        body: diff,
        text: lines(
          `Unit: ${diff.unit.id} (${diff.unit.progress})`,
          `Baseline: ${diff.baseline ? diff.baseline.id + (diff.baseline.available ? '' : ' (unavailable)') : 'none'}`,
          `Candidate: ${diff.candidate ? diff.candidate.id + (diff.candidate.stale ? ` (stale: ${diff.candidate.stale})` : '') : 'none'}`,
          ...diff.sourceChanges.map((c) => `  source ${c.change} ${c.path}`),
          ...diff.dependencyChanges.added.map((d) => `  dependency added ${d}`),
          ...diff.dependencyChanges.removed.map((d) => `  dependency removed ${d}`),
          `Runtime: candidate ${diff.runtime.candidate?.join(', ') || 'none'}, host ${diff.runtime.host?.join(', ') || 'none'}`,
          diff.runtime.reintroduced.length > 0 &&
            `  reintroduces ${diff.runtime.reintroduced.join(', ')} removed from the host; port without them or convert with --strategy native`,
          ...diff.files.map(
            (f) =>
              `  ${f.action.padEnd(9)} ${f.generated}` +
              (f.targets.length ? ' -> ' + f.targets.map((t) => t.path).join(', ') : '') +
              (f.hostCollision ? ' (exists in host)' : ''),
          ),
          ...diff.files.flatMap((f) => (f.patch ? [f.patch.trimEnd()] : [])),
        ),
      };
    }),
  );

  withFormat(
    program
      .command('accept <candidate>')
      .description('Record a candidate as integrated after its files were applied to the host')
      .option('--workspace [dir]', 'Host app directory with a workspace', '.')
      .requiredOption('--mapping <file>', 'JSON mapping of generated files to host targets')
      .option('--checks <file>', 'JSON check results and resolved tasks'),
  ).action(
    run<[string]>('accept', async (candidateId, flags) => {
      const { mapping: mappingFile, checks: checksFile } = flags as {
        mapping: string;
        checks?: string;
      };
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const mapping = (await readJsonFile(mappingFile, MappingSchema, 'mapping')) as MappingFile;
      const checks = checksFile
        ? ((await readJsonFile(checksFile, ChecksSchema, 'checks')) as ChecksFile)
        : undefined;
      const { unit, history, idempotent } = await ws.accept(candidateId, mapping, checks);
      return {
        body: {
          unit,
          history: history.id,
          idempotent,
          unresolvedBlocking: history.unresolvedBlocking,
        },
        text: lines(
          `${idempotent ? 'Already accepted' : 'Accepted'} ${candidateId} as ${history.id}`,
          `Unit: ${unit.id} -> ${unit.progress}`,
          ...history.unresolvedBlocking.map((t) => `  unresolved ${t}`),
        ),
      };
    }),
  );

  withFormat(
    program
      .command('status')
      .description('Show unit progress, pending candidates and drift')
      .option('--workspace [dir]', 'Host app directory with a workspace', '.'),
  ).action(
    run<[]>('status', async (flags) => {
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const units = await ws.status();
      return {
        body: { sourceRoot: ws.sourceRoot, units },
        text: lines(
          `Source: ${ws.sourceRoot}`,
          ...units.map(
            (u) =>
              `  ${u.id} [${u.progress}${u.strategy ? ', ' + u.strategy : ''}]` +
              (u.runtime.length ? ` runtime:${u.runtime.join(',')}` : '') +
              (u.sourceChanged ? ' source-changed' : '') +
              (u.targetChanges.length ? ` targets-changed:${u.targetChanges.length}` : '') +
              (u.pendingCandidates.length ? ` candidates:${u.pendingCandidates.length}` : '') +
              (u.unresolvedBlocking.length ? ` blocking:${u.unresolvedBlocking.length}` : '') +
              (u.accepted && !u.accepted.baselineAvailable ? ' baseline-unavailable' : ''),
          ),
        ),
      };
    }),
  );

  withOptions(
    withFormat(
      program
        .command('changes')
        .description('Find accepted units affected by source, config or compiler changes')
        .option('--workspace [dir]', 'Host app directory with a workspace', '.')
        .option('--since <ref>', 'Limit to files changed since a Git reference'),
    ),
  ).action(
    run<[]>('changes', async (flags) => {
      const ws = await Workspace.open(workspaceDir(flags.workspace));
      const since = (flags as { since?: string }).since;
      const report = await ws.changes({
        ...(since ? { since } : {}),
        overrides: await resolveOptions(flags),
      });
      return {
        body: report,
        text: lines(
          ...report.units
            .filter((u) => u.state !== 'unchanged')
            .map((u) => `  ${u.state.padEnd(11)} ${u.id}`),
          ...report.uncovered.map((p) => `  uncovered   ${p}`),
          report.units.every((u) => u.state === 'unchanged') &&
            !report.uncovered.length &&
            'No changes',
        ),
      };
    }),
  );
}
