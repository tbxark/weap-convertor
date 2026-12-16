import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import type * as ReactNs from 'react';
import type * as TypeScript from 'typescript';
import { describe, expect, it } from 'vitest';
import { compile } from '../packages/compiler/src/index.js';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof TypeScript;
const React = require('react') as typeof ReactNs;
const ReactJsxRuntime = require('react/jsx-runtime') as unknown;
const ReactDomServer = require('react-dom/server') as {
  renderToStaticMarkup: (el: ReactNs.ReactElement) => string;
};

function createRnShims() {
  const makeHost = (tag: string) => (allProps: Record<string, unknown>) => {
    const cleanProps: Record<string, unknown> = {};
    for (const k of Object.keys(allProps)) {
      if (k !== 'key' && k !== 'children') cleanProps[k] = allProps[k];
    }
    return React.createElement(tag, cleanProps, allProps.children as ReactNs.ReactNode);
  };

  return {
    View: makeHost('rn-view'),
    Text: makeHost('rn-text'),
    Pressable: makeHost('rn-pressable'),
    TextInput: makeHost('rn-text-input'),
    Switch: makeHost('rn-switch'),
    ScrollView: makeHost('rn-scroll-view'),
    Image: makeHost('rn-image'),
    StyleSheet: {
      create: <T extends Record<string, unknown>>(obj: T) => obj,
    },
    Dimensions: {
      get: () => ({ width: 375, height: 812, scale: 2 }),
    },
    Platform: {
      OS: 'ios',
      Version: '18.0',
    },
    Alert: {
      alert: () => undefined,
    },
    useWindowDimensions: () => ({ width: 375, height: 812 }),
  };
}

function loadGeneratedModules(files: Array<{ path: string; content: string | Uint8Array }>) {
  const fileMap = new Map<string, string>();
  for (const f of files) {
    if (typeof f.content === 'string') {
      fileMap.set(f.path, f.content);
    }
  }

  const cache = new Map<string, Record<string, unknown>>();
  const rnShims = createRnShims();

  const resolveTsPath = (fromFile: string, spec: string): string => {
    const baseDir = path.posix.dirname(fromFile);
    const joined = path.posix.normalize(path.posix.join(baseDir, spec));
    for (const candidate of [
      joined,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}/index.ts`,
      `${joined}/index.tsx`,
    ]) {
      if (fileMap.has(candidate)) return candidate;
    }
    throw new Error(`Cannot resolve "${spec}" from "${fromFile}"`);
  };

  const loadFile = (filePath: string): Record<string, unknown> => {
    const cached = cache.get(filePath);
    if (cached) return cached;
    const source = fileMap.get(filePath);
    if (source === undefined) {
      throw new Error(`Missing generated file: ${filePath}`);
    }
    const js = ts.transpileModule(source, {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        strict: true,
      },
    }).outputText;

    const exports: Record<string, unknown> = {};
    const mod = { exports };
    cache.set(filePath, exports);

    const fn = new vm.Script(
      `(function(exports, require, module) { ${js}\n })`,
    ).runInThisContext() as (
      e: Record<string, unknown>,
      r: (id: string) => unknown,
      m: { exports: Record<string, unknown> },
    ) => void;

    fn(
      exports,
      (spec: string) => {
        if (spec === 'react') return React;
        if (spec === 'react/jsx-runtime') return ReactJsxRuntime;
        if (spec === 'react-native') return rnShims;
        if (spec.startsWith('.')) {
          return loadFile(resolveTsPath(filePath, spec));
        }
        throw new Error(`Unexpected external import "${spec}" in "${filePath}"`);
      },
      mod,
    );
    cache.set(filePath, mod.exports);
    return mod.exports;
  };

  return { loadFile };
}

describe('Generated React Native Runtime Execution', () => {
  it('renders compiled component JSX, :host styles, wx:for lists, dataset casing, and built-in widgets', async () => {
    const res = await compile(
      {
        componentName: 'WidgetPanel',
        filename: 'components/widget-panel/index.wxml',
        wxml: `<view class="panel">
          <text class="heading">{{title}}</text>
          <progress percent="{{pct}}" show-info="true" />
          <checkbox-group bindchange="onCheck">
            <checkbox value="x" checked="true">Item X</checkbox>
            <checkbox value="y">Item Y</checkbox>
          </checkbox-group>
          <radio-group bindchange="onRadio">
            <radio value="r1" checked>Option 1</radio>
          </radio-group>
          <rich-text nodes="{{rich}}" />
          <view wx:for="{{ 2 }}" wx:key="*this" data-item-id="{{item}}" data-rawName="ok" bindtap="onRowTap">
            <text>Row {{item}}</text>
          </view>
        </view>`,
        styles: [
          {
            path: 'components/widget-panel/index.wxss',
            content: `:host { padding: 20rpx; } .heading { font-size: 32rpx; }`,
          },
        ],
        script: {
          path: 'components/widget-panel/index.js',
          content: `Component({
            properties: {
              title: { type: String, value: 'Dashboard' },
            },
            data: {
              pct: 75,
              rich: [{ name: 'strong', children: [{ type: 'text', text: 'Summary' }] }],
              lastTap: null,
            },
            methods: {
              onCheck() {},
              onRadio() {},
              onRowTap(e) {
                this.setData({ lastTap: e.currentTarget.dataset });
              },
            },
          });`,
        },
      },
      { migration: 'component', mode: 'strict' },
    );

    expect(res.status).toBe('success');
    const { loadFile } = loadGeneratedModules(res.files);
    const mod = loadFile('src/generated/components/WidgetPanel/index.tsx') as {
      default: ReactNs.ComponentType<Record<string, unknown>>;
    };
    const WidgetPanel = mod.default;

    const markup = ReactDomServer.renderToStaticMarkup(
      React.createElement(WidgetPanel, { title: 'Live Metrics' }),
    );
    expect(markup).toContain('Live Metrics');
    expect(markup).toContain('75%');
    expect(markup).toContain('Item X');
    expect(markup).toContain('Option 1');
    expect(markup).toContain('Summary');
    expect(markup).toContain('Row 0');
    expect(markup).toContain('Row 1');

    // Verify rendered View event preserves WeChat dataset casing (`itemId` vs `rawname`)
    const viewMod = loadFile('src/generated/components/WidgetPanel/WidgetPanelView.tsx') as {
      WidgetPanelView: (props: Record<string, unknown>) => ReactNs.ReactElement;
    };
    let capturedDataset: Record<string, unknown> | undefined;
    const viewTree = viewMod.WidgetPanelView({
      data: {
        title: 'Live Metrics',
        pct: 75,
        rich: [],
        lastTap: null,
      },
      handlers: {
        onCheck: () => undefined,
        onRadio: () => undefined,
        onRowTap: (ev: { currentTarget: { dataset: Record<string, unknown> } }) => {
          capturedDataset = ev.currentTarget.dataset;
        },
      },
      styles: { __host__: {}, heading: {} },
    });

    const pressables: Array<{ props: Record<string, unknown> }> = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (typeof el.props?.onPress === 'function') {
        pressables.push({ props: el.props });
      }
      if (el.props?.children) walk(el.props.children);
    };
    walk(viewTree);
    expect(pressables.length).toBeGreaterThanOrEqual(2);
    (pressables[0]!.props.onPress as () => void)();
    expect(capturedDataset).toEqual({ itemId: 0, rawname: 'ok' });
  });
});
