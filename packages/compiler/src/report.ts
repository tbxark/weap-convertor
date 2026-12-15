import {
  COMPILER_VERSION,
  sha256,
  stableStringify,
  UPSTREAM_REF,
  type CompilationManifest,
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

  // Account for style/config diagnostics that weren't captured as rules
  for (const d of diagnostics) {
    if (d.code.startsWith('MP3') && d.severity === 'error') {
      coverage.style.detected++;
      coverage.style.unsupported++;
    } else if (d.code.startsWith('MP5') && d.severity === 'error') {
      coverage.config.detected++;
      coverage.config.unsupported++;
    } else if (d.code.startsWith('MP6') && d.severity === 'error') {
      coverage.wxs.detected++;
      coverage.wxs.unsupported++;
    }
  }

  return coverage;
}

export function buildManifestAndReports(opts: {
  inputHash: string;
  options: CompileOptions;
  components: readonly ComponentIR[];
  project?: ProjectIR;
  codeFiles: readonly GeneratedFile[];
  diagnostics: readonly Diagnostic[];
  sourceToTarget: Record<string, string[]>;
  assets: { source: string; target: string; kind: 'local' | 'remote'; sha256?: string }[];
  apiCaps: Map<string, TargetApiCapability>;
}): { manifest: CompilationManifest; reportFiles: GeneratedFile[] } {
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
      profile: options.profile,
      designWidth: options.designWidth,
      rpxMode: options.rpxMode,
      fixedWidth: options.fixedWidth,
      pxScale: options.pxScale,
      eventMode: options.eventMode,
      emitIR: options.emitIR,
      emitSourceMaps: options.emitSourceMaps,
      tier1: Boolean(options.tier1),
      styles: options.styles,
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
    blocking: diagnostics.filter((d) => d.blocking).length,
  };

  const manualTasks: string[] = [];
  for (const d of diagnostics) {
    if (d.blocking || d.severity === 'error') {
      manualTasks.push(`[${d.code}] ${d.message}${d.span ? ` (${d.span.file})` : ''}`);
    }
  }
  for (const cap of apiCapabilities) {
    if (cap.support === 'manual' || cap.support === 'unsupported') {
      manualTasks.push(`Migrate ${cap.api} (${cap.count} call(s))`);
    }
  }

  const coverage = buildCoverage(components, diagnostics, apiCaps);

  const generatedFiles: CompilationManifest['generatedFiles'] = codeFiles.map((f) => ({
    path: f.path,
    kind: f.kind,
    sha256: sha256(f.content),
    ownership: f.path.startsWith('src/custom/') ? 'custom-seed' : 'generated',
    sources: Object.entries(sourceToTarget)
      .filter(([, targets]) => targets.includes(f.path))
      .map(([src]) => src)
      .sort(),
  }));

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
    irVersion: 2,
    compilerVersion: COMPILER_VERSION,
    upstreamRef: UPSTREAM_REF,
    inputHash,
    configHash,
    migration: options.migration,
    mode: options.mode,
    target: options.target,
    profile: options.profile,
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

  const reportLines: string[] = [
    '# weapp-convertor Migration Report',
    '',
    `- Target: \`${options.target}\``,
    `- Migration Mode: \`${options.migration}\``,
    `- Strictness: \`${options.mode}\``,
    `- Profile: \`${options.profile}\``,
    `- Diagnostics: ${diagnosticCounts.error} error(s), ${diagnosticCounts.warning} warning(s), ${diagnosticCounts.blocking} blocking`,
    '',
    '## Feature Coverage',
    '',
    '| Category | Detected | Supported | Partial | Manual | Unsupported |',
    '|---|---:|---:|---:|---:|---:|',
    `| Template | ${coverage.template.detected} | ${coverage.template.supported} | ${coverage.template.partial} | ${coverage.template.manual} | ${coverage.template.unsupported} |`,
    `| Script | ${coverage.script.detected} | ${coverage.script.supported} | ${coverage.script.partial} | ${coverage.script.manual} | ${coverage.script.unsupported} |`,
    `| Style | ${coverage.style.detected} | ${coverage.style.supported} | ${coverage.style.partial} | ${coverage.style.manual} | ${coverage.style.unsupported} |`,
    `| WXS | ${coverage.wxs.detected} | ${coverage.wxs.supported} | ${coverage.wxs.partial} | ${coverage.wxs.manual} | ${coverage.wxs.unsupported} |`,
    `| API | ${coverage.api.detected} | ${coverage.api.supported} | ${coverage.api.partial} | ${coverage.api.manual} | ${coverage.api.unsupported} |`,
    '',
    '## Manual Tasks',
    '',
    ...(manifest.manualTasks.length > 0 ? manifest.manualTasks.map((t) => `- ${t}`) : ['- None']),
    '',
  ];

  const reportFiles: GeneratedFile[] = [
    {
      path: 'migration/manifest.json',
      kind: 'report',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    {
      path: 'migration/diagnostics.json',
      kind: 'report',
      content: `${JSON.stringify(diagnostics, null, 2)}\n`,
    },
    {
      path: 'migration/compatibility.json',
      kind: 'report',
      content: `${JSON.stringify({ coverage, apiCapabilities, permissions, dependencies }, null, 2)}\n`,
    },
    {
      path: 'migration/report.md',
      kind: 'report',
      content: reportLines.join('\n'),
    },
  ];

  if (options.emitIR) {
    for (const comp of components) {
      reportFiles.push({
        path: `migration/ir/${comp.id}.json`,
        kind: 'report',
        content: `${JSON.stringify(comp, null, 2)}\n`,
      });
    }
  }

  return { manifest, reportFiles };
}
