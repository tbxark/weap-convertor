import {
  COMPILER_VERSION,
  toPascalCase,
  sha256,
  stableStringify,
  UPSTREAM_REF,
  type CompilationManifest,
  type MigrationReport,
  type MigrationTask,
  type CompileOptions,
  type ComponentIR,
  type Diagnostic,
  type FeatureCoverage,
  type FeatureStats,
  type GeneratedFile,
  type ProjectIR,
  type TargetApiCapability,
} from '@weapp-convertor/core';

function emptyStats(): FeatureStats {
  return { detected: 0, supported: 0, partial: 0, manual: 0, unsupported: 0 };
}

export function buildCoverage(
  components: readonly ComponentIR[],
  diagnostics: readonly Diagnostic[],
  apiCaps: Map<string, TargetApiCapability>,
  configFiles: readonly string[] = [],
): FeatureCoverage {
  const coverage: FeatureCoverage = {
    template: emptyStats(),
    script: emptyStats(),
    style: emptyStats(),
    wxs: emptyStats(),
    config: emptyStats(),
    api: emptyStats(),
  };

  for (const comp of components) {
    // Template elements
    const countNodes = (nodes: ComponentIR['template']): void => {
      for (const n of nodes) {
        coverage.template.detected++;
        if (n.kind === 'unsupported') {
          coverage.template.unsupported++;
        } else {
          coverage.template.supported++;
        }
        if (n.kind === 'element' || n.kind === 'fragment' || n.kind === 'unsupported') {
          countNodes(n.children);
        } else if (n.kind === 'if') {
          for (const b of n.branches) countNodes(b.body);
        } else if (n.kind === 'for') {
          countNodes(n.body);
        }
      }
    };
    countNodes(comp.template);

    // Script features
    if (comp.script) {
      const s = comp.script;
      const units = s.state.length + s.properties.length + s.methods.length + s.observers.length;
      coverage.script.detected += Math.max(1, units);
      if (s.stateMode === 'unresolved') {
        coverage.script.unsupported += Math.max(1, units);
      } else {
        coverage.script.supported += Math.max(1, units);
      }
    }

    // Style rules
    coverage.style.detected += comp.styles.length;
    for (const r of comp.styles) {
      if (r.parsedSelector.supported) coverage.style.supported++;
      else coverage.style.unsupported++;
    }

    // WXS
    coverage.wxs.detected += comp.wxsModules.length;
    coverage.wxs.supported += comp.wxsModules.length;
  }

  for (const [, cap] of apiCaps) {
    coverage.api.detected += cap.count;
    if (cap.support === 'native' || cap.support === 'adapter') {
      coverage.api.supported += cap.count;
    } else if (cap.support === 'manual') {
      coverage.api.manual += cap.count;
    } else {
      coverage.api.unsupported += cap.count;
    }
  }

  // Count each parsed JSON document once, regardless of the number of issues.
  const configStatus = new Map<string, 'supported' | 'partial' | 'unsupported'>(
    configFiles.map((file) => [file, 'supported']),
  );
  for (const d of diagnostics) {
    const file = d.span?.file;
    if (file && configStatus.has(file)) {
      if (d.severity === 'error') configStatus.set(file, 'unsupported');
      else if (d.severity === 'warning' && configStatus.get(file) === 'supported')
        configStatus.set(file, 'partial');
    }
    if (d.code.startsWith('MP3') && d.severity === 'error') {
      coverage.style.detected++;
      coverage.style.unsupported++;
    } else if (d.code.startsWith('MP6') && d.severity === 'error') {
      coverage.wxs.detected++;
      coverage.wxs.unsupported++;
    }
  }

  coverage.config.detected = configStatus.size;
  for (const status of configStatus.values()) coverage.config[status]++;
  return coverage;
}

export function buildManifestAndReports(opts: {
  entry?: string;
  unit?: CompilationManifest['unit'];
  configFiles: readonly string[];
  inputHash: string;
  options: CompileOptions;
  components: readonly ComponentIR[];
  project?: ProjectIR;
  codeFiles: readonly GeneratedFile[];
  diagnostics: readonly Diagnostic[];
  sourceToTarget: Record<string, string[]>;
  assets: { source: string; target: string; kind: 'local' | 'remote'; sha256?: string }[];
  apiCaps: Map<string, TargetApiCapability>;
}): { report: MigrationReport; manifest: CompilationManifest; reportFiles: GeneratedFile[] } {
  const {
    inputHash,
    options,
    components,
    project,
    codeFiles,
    diagnostics,
    sourceToTarget,
    assets,
    apiCaps,
  } = opts;

  const configHash = sha256(
    stableStringify({
      migration: options.migration,
      mode: options.mode,
      stateMode: options.stateMode,
      target: options.target,
      designWidth: options.designWidth,
      rpxMode: options.rpxMode,
      fixedWidth: options.fixedWidth,
      pxScale: options.pxScale,
      eventMode: options.eventMode,
      ...(options.strategy ? { strategy: options.strategy } : {}),
      emitIR: options.emitIR,
      emitSourceMaps: options.emitSourceMaps,
      capabilities: options.capabilities,
      styles: options.styles,
      miniprogramRoot: options.miniprogramRoot,
      resolveAlias: options.resolveAlias,
      ignore: options.ignore,
      plugins: options.plugins?.map((p) => p.name),
    }),
  );

  const contracts: CompilationManifest['contracts'] = {};
  const stateModes: CompilationManifest['stateModes'] = {};
  const stylesOrigin: Record<string, string[]> = {};

  for (const c of components) {
    contracts[c.id] = c.contract;
    stateModes[c.id] = c.script?.stateMode ?? 'hooks';
    stylesOrigin[c.id] = c.styleDeps;
  }

  const dependencies: Record<string, string> = {};
  const apiCapabilities: CompilationManifest['apiCapabilities'] = [];
  for (const [api, info] of [...apiCaps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    Object.assign(dependencies, info.dependencies);
    apiCapabilities.push({
      api,
      support: info.support,
      count: info.count,
      dependencies: Object.keys(info.dependencies).sort(),
    });
  }

  const diagnosticCounts = {
    error: diagnostics.filter((d) => d.severity === 'error').length,
    warning: diagnostics.filter((d) => d.severity === 'warning').length,
    info: diagnostics.filter((d) => d.severity === 'info').length,
    blocking: diagnostics.filter((d) => d.blocking || d.severity === 'error').length,
  };

  const manualTasks: string[] = [];
  for (const d of diagnostics) {
    if (d.blocking || d.severity === 'error' || d.code === 'MP4003') {
      manualTasks.push(`[${d.code}] ${d.message}${d.span ? ` (${d.span.file})` : ''}`);
    }
  }
  for (const cap of apiCapabilities) {
    if (cap.support === 'manual' || cap.support === 'unsupported') {
      manualTasks.push(`Migrate ${cap.api} (${cap.count} call(s))`);
    }
  }

  const coverage = buildCoverage(components, diagnostics, apiCaps, opts.configFiles);

  const sourcesByTarget = new Map<string, string[]>();
  for (const source of Object.keys(sourceToTarget).sort()) {
    for (const target of sourceToTarget[source]!) {
      const sources = sourcesByTarget.get(target) ?? [];
      sources.push(source);
      sourcesByTarget.set(target, sources);
    }
  }

  const generatedFiles: CompilationManifest['generatedFiles'] = codeFiles.map((f) => ({
    path: f.path,
    kind: f.kind,
    sha256: sha256(f.content),
    ownership: f.path.startsWith('src/custom/') ? 'custom-seed' : 'generated',
    sources: sourcesByTarget.get(f.path) ?? [],
  }));

  const irFiles: GeneratedFile[] = options.emitIR
    ? components.map((comp) => ({
        path: 'migration/ir/' + comp.id + '.json',
        kind: 'report',
        content: JSON.stringify(comp, null, 2) + '\n',
      }))
    : [];
  for (const file of irFiles) {
    generatedFiles.push({
      path: file.path,
      kind: file.kind,
      ownership: 'generated',
      sources: [],
      sha256: sha256(file.content),
    });
  }

  const routes = (project?.appConfig?.routes ?? []).map((r) => ({
    routeId: r.routeId,
    pagePath: r.pagePath,
    screenName: r.screenName,
    isTab: r.isTab,
  }));

  const permissionSet = new Set<string>(Object.keys(project?.appConfig?.permission ?? {}));
  for (const [, cap] of apiCaps) {
    for (const p of cap.permissions?.android ?? []) permissionSet.add(p);
    for (const p of Object.keys(cap.permissions?.ios ?? {})) permissionSet.add(p);
  }
  const permissions = [...permissionSet].sort();

  const manifest: CompilationManifest = {
    schemaVersion: 2,
    ...(opts.entry ? { entry: opts.entry } : {}),
    ...(opts.unit ? { unit: opts.unit } : {}),
    irVersion: 2,
    compilerVersion: COMPILER_VERSION,
    upstreamRef: UPSTREAM_REF,
    inputHash,
    configHash,
    migration: options.migration,
    mode: options.mode,
    target: options.target,
    sourceToTarget,
    generatedFiles,
    contracts,
    stateModes,
    routes,
    stylesOrigin,
    assets,
    apiCapabilities,
    dependencies,
    permissions,
    diagnosticCounts,
    coverage,
    manualTasks: [...new Set(manualTasks)].sort(),
  };

  const tasks = new Map<string, MigrationTask>();
  for (const d of diagnostics) {
    if (
      d.severity === 'info' ||
      (!d.blocking &&
        d.severity === 'warning' &&
        !['MP4003', 'MP1001', 'MP5001'].includes(d.code) &&
        !d.feature?.startsWith('type.') &&
        d.feature !== 'npm.review' &&
        d.feature !== 'style.inline' &&
        d.feature !== 'page.events' &&
        d.feature !== 'strategy.compat')
    )
      continue;
    const id = d.code + '-' + sha256([d.feature, d.message].join('|')).slice(0, 12);
    const source = d.span?.file;
    const task: MigrationTask = tasks.get(id) ?? {
      id,
      priority: d.blocking ? (d.feature?.includes('Payment') ? 'critical' : 'high') : 'normal',
      blocking: d.blocking,
      message: d.message,
      action: d.suggestion ?? 'Review the affected implementation and re-run verification.',
      sources: [],
      targets: [],
      affected: [],
    };
    if (d.feature?.startsWith('api.wx.'))
      task.targets.push('src/custom/adapters/manual' + toPascalCase(d.feature.slice(7)) + '.ts');
    if (source) {
      task.sources.push(source + ':' + d.span!.start);
      task.targets.push(...(sourceToTarget[source] ?? []));
      for (const c of components) {
        if (
          c.source === source ||
          c.styleDeps.includes(source) ||
          c.source.replace(/\.wxml$/, '') === source.replace(/\.(js|ts|json)$/, '') ||
          c.dependencies.some((dep) => dep.to === source)
        ) {
          task.affected.push(c.id);
          task.targets.push(...(sourceToTarget[c.source] ?? []));
        }
      }
    }
    tasks.set(id, task);
  }
  for (const task of tasks.values()) {
    for (const field of ['affected', 'targets', 'sources'] as const)
      task[field] = [...new Set(task[field])].sort();
  }
  const report: MigrationReport = {
    diagnostics,
    tasks: [...tasks.values()].sort(
      (a, b) => a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id),
    ),
    units: components.map((c) => ({
      name: c.id,
      kind: c.kind,
      status: diagnostics.some(
        (d) => d.feature === 'project.discovery' && d.span?.file === c.source,
      )
        ? 'placeholder'
        : Array.from(tasks.values()).some((task) => task.affected.includes(c.id))
          ? 'partial'
          : 'converted',
    })),
    checks: {
      dependencies: 'NOT RUN',
      syntax:
        options.target !== 'react-native' || !codeFiles.length
          ? 'NOT RUN'
          : diagnostics.some((d) => d.code === 'MP7003')
            ? 'FAIL'
            : 'PASS',
      imports:
        !codeFiles.length || options.target !== 'react-native'
          ? 'NOT RUN'
          : diagnostics.some((d) => d.feature === 'validate.imports' || d.feature === 'asset.local')
            ? 'FAIL'
            : 'PASS',
      typescript: 'NOT RUN',
      bundle: 'NOT RUN',
      ios: 'NOT RUN',
      android: 'NOT RUN',
      device: 'NOT RUN',
    },
    dependencies,
    permissions,
    coverage,
    apiCapabilities,
  };
  const reportFiles: GeneratedFile[] = [
    {
      path: 'migration/manifest.json',
      kind: 'report',
      content: JSON.stringify(manifest, null, 2) + '\n',
    },
    {
      path: 'migration/report.json',
      kind: 'report',
      content: JSON.stringify(report, null, 2) + '\n',
    },
    { path: 'migration/report.md', kind: 'report', content: renderReport(report) },
    ...irFiles,
  ];
  return { manifest, report, reportFiles };
}

export function renderReport(report: MigrationReport): string {
  const lines = [
    '# Migration report',
    '',
    '## Verification',
    '',
    ...Object.entries(report.checks).map(([name, status]) => '- ' + name + ' — ' + status),
    '',
    '## Migration units',
    '',
  ];
  for (const kind of new Set(report.units.map((u) => u.kind))) {
    const units = report.units.filter((u) => u.kind === kind);
    lines.push(
      '- ' +
        kind +
        ' (' +
        units.length +
        ') ' +
        ['converted', 'partial', 'placeholder']
          .map((status) => status + ' ' + units.filter((u) => u.status === status).length)
          .join(', '),
    );
  }
  lines.push('', '## Manual tasks', '');
  for (const task of report.tasks) {
    lines.push(
      '### ' + task.priority + ' · ' + task.id + (task.blocking ? ' · release blocker' : ''),
      '',
      task.message,
      '',
      task.action,
      '',
    );
    for (const field of ['sources', 'targets', 'affected'] as const)
      if (task[field].length) lines.push('- ' + field + ' — ' + task[field].join(', '));
    lines.push('');
  }
  lines.push(
    '## Dependencies',
    '',
    ...Object.entries(report.dependencies).map(([n, v]) => '- ' + n + ' ' + v),
    '',
    '## Permissions',
    '',
    ...report.permissions.map((p) => '- ' + p),
    '',
    '## Diagnostics',
    '',
    ...report.diagnostics.map((d) => '- ' + d.code + ' ' + d.message),
    '',
  );
  return lines.join('\n');
}
