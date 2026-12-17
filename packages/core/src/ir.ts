import type {
  Expression,
  File,
  FunctionParameter,
  Statement,
  TSTypeAnnotation,
} from '@babel/types';

export const IR_VERSION = 2 as const;

export interface SourceSpan {
  /** Normalized project-relative POSIX path */
  file: string;
  /** UTF-16 inclusive start offset */
  start: number;
  /** UTF-16 exclusive end offset */
  end: number;
}

export interface Origin {
  id: string;
  span: SourceSpan;
}

export interface Expr {
  ast: Expression;
  raw: string;
  span: SourceSpan;
}

export type Segment = { kind: 'literal'; value: string } | { kind: 'expression'; value: Expr };

export type Value =
  | { kind: 'literal'; value: string | boolean }
  | { kind: 'expression'; value: Expr }
  | { kind: 'interpolated'; parts: Segment[] };

export interface AttributeIR {
  name: string;
  value: Value;
  span: SourceSpan;
}

export interface EventIR {
  worklet?: boolean;
  name: string;
  handler: string;
  mode: 'bind' | 'catch';
  capture: boolean;
  span: SourceSpan;
}

export type KeyIR = { kind: 'self' } | { kind: 'property'; name: string } | { kind: 'index' };

export type UiNode = Origin &
  (
    | {
        kind: 'element';
        tag: string;
        attrs: AttributeIR[];
        events: EventIR[];
        letBindings?: { name: string; value: Expr }[];
        children: UiNode[];
      }
    | { kind: 'text'; parts: Segment[] }
    | { kind: 'fragment'; letBindings?: { name: string; value: Expr }[]; children: UiNode[] }
    | { kind: 'if'; branches: { test: Expr | null; body: UiNode[] }[] }
    | {
        kind: 'for';
        source: Expr;
        item: string;
        index: string;
        key: KeyIR;
        body: UiNode[];
      }
    | { kind: 'slot'; name: string | null }
    | { kind: 'template-call'; name: string; selector?: Expr; data?: Expr }
    | { kind: 'template-def'; name: string; body: UiNode[] }
    | { kind: 'include'; src: string }
    | { kind: 'import'; src: string }
    | { kind: 'wxs'; module: string; src?: string; code?: string }
    | { kind: 'unsupported'; feature: string; children: UiNode[] }
  );

export interface StateFieldIR extends Origin {
  name: string;
  initializer?: Expr;
  typeHint?: string;
}

export interface PropertyIR extends StateFieldIR {
  wxType: string[];
  optionalTypes?: string[];
  observer?: string;
}

export interface MethodIR extends Origin {
  name: string;
  body: Statement[];
  params: FunctionParameter[];
  paramNames: string[];
  returnType?: TSTypeAnnotation | null;
  async: boolean;
  references: string[];
  readsData: boolean;
  writesData: boolean;
  usesThisAfterSetData: boolean;
  hasSetDataCallback: boolean;
  hasNestedSetDataPath: boolean;
  usesThisEscape: boolean;
}

export interface LifecycleIR extends Origin {
  name: string;
  phase: 'component' | 'page' | 'pageLifetime' | 'app';
  method: MethodIR;
}

export interface ObserverIR extends Origin {
  targets: string[];
  wildcard: boolean;
  handlerName?: string;
  method: MethodIR;
  order: number;
}

export interface ApiCallIR extends Origin {
  api: string;
  objectName: string;
  hasSuccess: boolean;
  hasFail: boolean;
  hasComplete: boolean;
  usesReturnTask: boolean;
  dynamic: boolean;
  rawCode: string;
}

export interface TriggerEventIR extends Origin {
  eventName: string;
  detailRaw?: string;
  bubbles: boolean;
  composed: boolean;
}

export interface ScriptImportIR {
  source: string;
  kind: 'esm' | 'cjs';
  specifiers: string[];
  span: SourceSpan;
}

export interface ScriptIR {
  source?: string;
  registration: 'page' | 'component' | 'app' | 'behavior' | 'none';
  original: File;
  state: StateFieldIR[];
  properties: PropertyIR[];
  methods: MethodIR[];
  lifecycle: LifecycleIR[];
  observers: ObserverIR[];
  behaviors: string[];
  apiCalls: ApiCallIR[];
  triggerEvents: TriggerEventIR[];
  instanceFields: string[];
  imports: ScriptImportIR[];
  usesGetApp: boolean;
  usesGetCurrentPages: boolean;
  usesSelectorQuery: boolean;
  externalClasses?: string[];
  hasExportMethod?: boolean;
  isPageComponent?: boolean;
  relations?: string[];
  componentOptions?: {
    multipleSlots?: boolean;
    addGlobalClass?: boolean;
    styleIsolation?: ComponentConfigIR['styleIsolation'];
    pureDataPattern?: string;
  };
  stateMode: 'hooks' | 'store' | 'unresolved';
  stateModeReasons: string[];
}

export type StyleValueIR =
  | {
      kind: 'length';
      px: number;
      rpx: number;
      vw: number;
      vh: number;
      safeTop?: number;
      safeBottom?: number;
      safeLeft?: number;
      safeRight?: number;
    }
  | {
      kind: 'motion';
      duration: string;
      timing: string;
      target: string;
      iterations?: number | 'infinite';
      frames?: Record<string, Record<string, unknown>>;
    }
  | { kind: 'number'; value: number; unit: 'px' | 'rpx' | 'unitless' }
  | { kind: 'percent'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'expression'; value: Expr }
  | { kind: 'unsupported'; raw: string };

export interface StyleDeclarationIR extends Origin {
  property: string;
  value: StyleValueIR;
  important: boolean;
  specificity: [number, number, number];
  order: number;
}

export interface StyleSelectorPart {
  raw: string;
  classes: string[];
  ids: string[];
  tags: string[];
  combinators: ('descendant' | 'child' | 'adjacent' | 'sibling')[];
  supported: boolean;
  ignored?: boolean;
  unsupportedReason?: string;
}

export interface StyleRuleIR extends Origin {
  selector: string;
  parsedSelector: StyleSelectorPart;
  specificity: [number, number, number];
  order: number;
  media?: string;
  declarations: StyleDeclarationIR[];
}

export interface ComponentConfigIR {
  component: boolean;
  usingComponents: Record<string, string>;
  localComponentTags?: string[];
  componentPlaceholder?: Record<string, string>;
  componentFallbacks?: Record<string, string>;
  styleIsolation:
    'isolated' | 'apply-shared' | 'shared' | 'page-isolated' | 'page-apply-shared' | 'page-shared';
  addGlobalClass: boolean;
  externalClasses: string[];
  multipleSlots: boolean;
  navigationStyle?: 'default' | 'custom';
  navigationBarTitleText?: string;
  navigationBarBackgroundColor?: string;
  navigationBarTextStyle?: 'black' | 'white';
  backgroundColor?: string;
  enablePullDownRefresh?: boolean;
  onReachBottomDistance?: number;
}

export interface TabBarItemIR {
  pagePath: string;
  text: string;
  iconPath?: string;
  selectedIconPath?: string;
}

export interface RouteIR {
  routeId: string;
  pagePath: string;
  screenName: string;
  isSubPackage: boolean;
  subPackageRoot?: string;
  isTab: boolean;
  isEntry?: boolean;
}

export interface AppConfigIR {
  entryPagePath?: string;
  resolveAlias?: Record<string, string>;
  pages: string[];
  subPackages: { root: string; name?: string; pages: string[] }[];
  window: {
    navigationStyle?: 'default' | 'custom';
    navigationBarTitleText?: string;
    navigationBarBackgroundColor?: string;
    navigationBarTextStyle?: 'black' | 'white';
    backgroundColor?: string;
    enablePullDownRefresh?: boolean;
    onReachBottomDistance?: number;
  };
  tabBar?: {
    color?: string;
    selectedColor?: string;
    backgroundColor?: string;
    borderStyle?: string;
    custom?: boolean;
    list: TabBarItemIR[];
  };
  usingComponents: Record<string, string>;
  localComponentTags?: string[];
  permission: Record<string, { desc: string }>;
  requiredPrivateInfos: string[];
  routes: RouteIR[];
}

export interface WxsExportIR {
  name: string;
  kind: 'function' | 'value';
  params: string[];
}

export interface WxsModuleIR extends Origin {
  moduleName: string;
  sourceFile: string;
  targetFile: string;
  exports: WxsExportIR[];
  code: string;
  dependencies: string[];
  isDependency?: boolean;
}

export interface SymbolInfo {
  name: string;
  kind: 'data' | 'prop' | 'method' | 'wxs' | 'loop-var' | 'slot' | 'template' | 'external';
  scope: string;
  type: string;
  typeSource: 'hint' | 'schema' | 'inferred' | 'unresolved';
  origin?: SourceSpan;
}

export interface Dependency {
  kind: 'component' | 'template' | 'include' | 'script' | 'style' | 'wxs' | 'behavior' | 'asset';
  from: string;
  to: string;
  span?: SourceSpan;
}

export interface EventContract {
  name: string;
  payloadType: string;
  detailType: string;
  source: 'wxml' | 'triggerEvent' | 'inferred';
}

export interface ComponentContract {
  dataFields: { name: string; type: string; required: boolean; source: SymbolInfo['typeSource'] }[];
  props: {
    name: string;
    type: string;
    required: boolean;
    defaultValue?: string;
    source: SymbolInfo['typeSource'];
  }[];
  handlers: {
    name: string;
    signature: string;
    eventName?: string;
    eventParamType?: string;
  }[];
  events: EventContract[];
  slots: string[];
  requiredAdapters: string[];
}

export interface ComponentIR {
  irVersion: typeof IR_VERSION;
  id: string;
  name: string;
  kind: 'page' | 'component' | 'app' | 'view';
  source: string;
  sourceLineOffsets?: number[];
  template: UiNode[];
  script?: ScriptIR;
  styles: StyleRuleIR[];
  styleDeps: string[];
  wxsModules: WxsModuleIR[];
  config: ComponentConfigIR;
  symbols: SymbolInfo[];
  dependencies: Dependency[];
  contract: ComponentContract;
}

export interface SourceTsConfigFlags {
  strict?: boolean;
  strictNullChecks?: boolean;
  noImplicitAny?: boolean;
  noUncheckedIndexedAccess?: boolean;
}

export interface ProjectIR {
  irVersion: typeof IR_VERSION;
  root: string;
  appConfig?: AppConfigIR;
  appScript?: ScriptIR;
  appStyles: StyleRuleIR[];
  components: ComponentIR[];
  behaviors: Map<string, ScriptIR>;
  wxsModules: WxsModuleIR[];
  dependencies: Dependency[];
  sourceTsConfig?: SourceTsConfigFlags;
}
