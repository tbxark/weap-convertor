import {
  DiagnosticCodes,
  type ApiRule,
  type CompilerPass,
  type CompilerPlugin,
  type ComponentRule,
  type CompilationContext,
  type OverrideOptions,
  type PluginApi,
  type PreprocessorRule,
  type StylePropertyRule,
  type TargetBackend,
} from '@weapp-convertor/core';

export class PluginRegistry {
  readonly targetBackends = new Map<string, TargetBackend>();
  readonly componentRules = new Map<string, ComponentRule>();
  readonly stylePropertyRules = new Map<string, StylePropertyRule>();
  readonly apiRules = new Map<string, ApiRule>();
  readonly preprocessors = new Map<string, PreprocessorRule>();
  readonly passes: Record<
    'normalize' | 'analyze' | 'lower',
    Array<{ plugin: string; pass: CompilerPass }>
  > = {
    normalize: [],
    analyze: [],
    lower: [],
  };

  registerBuiltinTarget(backend: TargetBackend): void {
    this.targetBackends.set(backend.id, backend);
  }

  loadTargets(targets: readonly TargetBackend[] | undefined, ctx: CompilationContext): void {
    if (!targets) return;
    for (const backend of targets) {
      if (this.targetBackends.has(backend.id)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.INTERNAL_INVARIANT,
          severity: 'warning',
          message: `Overriding target backend "${backend.id}" from compile options`,
          feature: 'target.register',
          blocking: false,
        });
      }
      this.targetBackends.set(backend.id, backend);
    }
  }

  loadPlugins(plugins: readonly CompilerPlugin[] | undefined, ctx: CompilationContext): void {
    if (!plugins) return;
    for (const plugin of plugins) {
      if (plugin.apiVersion !== 2) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.INTERNAL_INVARIANT,
          severity: 'error',
          message: `Plugin "${plugin.name}" has unsupported apiVersion ${String(plugin.apiVersion)}; expected 2`,
          feature: 'plugin.version',
          blocking: true,
        });
        continue;
      }

      const api: PluginApi = {
        registerTarget: (backend: TargetBackend, opts?: OverrideOptions) => {
          if (this.targetBackends.has(backend.id) && !opts?.override) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.INTERNAL_INVARIANT,
              severity: 'error',
              message: `Plugin "${plugin.name}" attempted to overwrite target backend "${backend.id}" without { override: true }`,
              feature: 'plugin.target',
              blocking: true,
            });
            return;
          }
          this.targetBackends.set(backend.id, backend);
        },
        registerComponent: (rule: ComponentRule, opts?: OverrideOptions) => {
          if (this.componentRules.has(rule.tag) && !opts?.override) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.INTERNAL_INVARIANT,
              severity: 'error',
              message: `Plugin "${plugin.name}" attempted to overwrite component rule "${rule.tag}" without { override: true }`,
              feature: 'plugin.component',
              blocking: true,
            });
            return;
          }
          this.componentRules.set(rule.tag, rule);
        },
        registerStyleProperty: (rule: StylePropertyRule) => {
          this.stylePropertyRules.set(rule.property, rule);
        },
        registerApi: (rule: ApiRule, opts?: OverrideOptions) => {
          if (this.apiRules.has(rule.name) && !opts?.override) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.INTERNAL_INVARIANT,
              severity: 'error',
              message: `Plugin "${plugin.name}" attempted to overwrite API rule "${rule.name}" without { override: true }`,
              feature: 'plugin.api',
              blocking: true,
            });
            return;
          }
          this.apiRules.set(rule.name, rule);
        },
        registerPreprocessor: (rule: PreprocessorRule) => {
          this.preprocessors.set(rule.extension.toLowerCase(), rule);
        },
        addPass: (stage, pass) => {
          this.passes[stage].push({ plugin: plugin.name, pass });
        },
      };

      try {
        plugin.setup(api);
      } catch (err) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.INTERNAL_INVARIANT,
          severity: 'error',
          message: `Plugin "${plugin.name}" setup threw error: ${err instanceof Error ? err.message : String(err)}`,
          feature: 'plugin.setup',
          blocking: true,
        });
      }
    }
  }
}
