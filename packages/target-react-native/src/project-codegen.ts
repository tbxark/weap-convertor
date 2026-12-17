import {
  toPascalCase,
  type AppConfigIR,
  type ComponentIR,
  type GeneratedFile,
  type SourceTsConfigFlags,
} from '@weapp-convertor/core';
import { expoTemplate, expoModules } from '@weapp-convertor/runtime';
import { formatJson, formatTypeScript } from './format.js';
import { REACT_NAVIGATION_NATIVE_VERSION } from './native-navigation.js';

export interface ProjectScaffoldInput {
  projectName: string;
  appConfig: AppConfigIR;
  components?: ComponentIR[];
  extraDependencies: Record<string, string>;
  extraPermissions?: {
    ios?: Record<string, string>;
    android?: string[];
  };
  hasUiHost?: boolean;
  sourceTsConfig?: SourceTsConfigFlags;
}

function slugOf(name: string, fallback: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || fallback
  );
}

/** An empty Expo app that converted units are integrated into one at a time. */
/** React Navigation packages shared by the project scaffold and the migration host shell. */
const NAVIGATION_DEPENDENCIES = {
  '@react-navigation/native': REACT_NAVIGATION_NATIVE_VERSION,
  '@react-navigation/native-stack': '^7.21.0',
};

function renderShellApp(looseNavigatorId: string): string {
  return `import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { navigationRef } from './src/navigation/ref';
import { screens } from './src/navigation/screens';

const Stack = createNativeStackNavigator();

export default function App() {
  return (
    <NavigationContainer ref={navigationRef}>
      <Stack.Navigator${looseNavigatorId}>
        {screens.map((screen) => (
          <Stack.Screen
            key={screen.name}
            name={screen.name}
            component={screen.component}
            options={screen.options}
          />
        ))}
      </Stack.Navigator>
    </NavigationContainer>
  );
}
`;
}

const SHELL_REF = `import { createNavigationContainerRef } from '@react-navigation/native';

/** Root navigator, for compat units that register the Runtime navigation bridge. */
export const navigationRef = createNavigationContainerRef();
`;

const SHELL_SCREENS = `import type { ComponentType } from 'react';
import { Text, View } from 'react-native';

export interface ScreenEntry {
  /** Converted pages navigate by page path, such as 'pages/detail/index'. */
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  component: ComponentType<any>;
  options?: { title?: string; headerShown?: boolean };
}

function Welcome() {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <Text>Migration in progress</Text>
    </View>
  );
}

/** Register migrated screens here. The first entry is the initial route. */
export const screens: ScreenEntry[] = [
  { name: 'welcome', component: Welcome, options: { title: 'Welcome' } },
];
`;

function compilerOptionsWithSourceFlags(
  base: Record<string, unknown>,
  sourceTsConfig: SourceTsConfigFlags | undefined,
  includeNoUncheckedByDefault: boolean,
): Record<string, unknown> {
  return {
    ...base,
    ...(sourceTsConfig?.strict === false || sourceTsConfig?.strictNullChecks === false
      ? { strictNullChecks: false }
      : {}),
    ...(sourceTsConfig?.strict === false || sourceTsConfig?.noImplicitAny === false
      ? { noImplicitAny: false }
      : {}),
    ...(sourceTsConfig?.noUncheckedIndexedAccess === true ||
    (includeNoUncheckedByDefault &&
      sourceTsConfig?.strict !== false &&
      sourceTsConfig?.strictNullChecks !== false)
      ? { noUncheckedIndexedAccess: true }
      : {}),
  };
}

/**
 * An empty Expo app that converted units are integrated into one at a time. It already has the
 * React Navigation container that converted pages rely on, and a screen registry to extend.
 */
export async function generateHostShell(input: {
  projectName: string;
  sourceTsConfig?: SourceTsConfigFlags;
}): Promise<GeneratedFile[]> {
  const slug = slugOf(input.projectName, 'app');
  const { manifest, tsconfig, app, entry, gitignore, license } = expoTemplate;
  return [
    {
      path: 'package.json',
      kind: 'config',
      content: formatJson({
        ...manifest,
        name: slug,
        scripts: { ...manifest.scripts, typecheck: 'tsc --noEmit' },
        dependencies: {
          ...NAVIGATION_DEPENDENCIES,
          'react-native-safe-area-context': expoModules['react-native-safe-area-context'],
          'react-native-screens': expoModules['react-native-screens'],
          ...manifest.dependencies,
        },
      }),
    },
    { path: manifest.main, kind: 'code', content: entry },
    { path: '.gitignore', kind: 'config', content: gitignore },
    { path: 'EXPO_TEMPLATE_LICENSE.txt', kind: 'config', content: license },
    {
      path: 'app.json',
      kind: 'config',
      content: formatJson({ expo: { ...app, name: input.projectName, slug } }),
    },
    {
      path: 'tsconfig.json',
      kind: 'config',
      content: formatJson({
        ...tsconfig,
        compilerOptions: compilerOptionsWithSourceFlags(
          tsconfig.compilerOptions,
          input.sourceTsConfig,
          false,
        ),
      }),
    },
    {
      path: 'App.tsx',
      kind: 'code',
      content: await formatTypeScript(
        renderShellApp(
          input.sourceTsConfig?.strict === false ||
            input.sourceTsConfig?.strictNullChecks === false
            ? ' id={undefined}'
            : '',
        ),
        'App.tsx',
      ),
    },
    {
      path: 'src/navigation/ref.ts',
      kind: 'code',
      content: await formatTypeScript(SHELL_REF, 'ref.ts'),
    },
    {
      path: 'src/navigation/screens.tsx',
      kind: 'code',
      content: await formatTypeScript(SHELL_SCREENS, 'screens.tsx'),
    },
  ];
}

export async function generateProjectScaffold(
  input: ProjectScaffoldInput,
): Promise<GeneratedFile[]> {
  const {
    projectName,
    appConfig,
    components = [],
    extraDependencies,
    extraPermissions,
    hasUiHost = false,
    sourceTsConfig,
  } = input;
  const files: GeneratedFile[] = [];
  const slug = slugOf(projectName, 'weapp-app');

  const { manifest, tsconfig, app, entry, gitignore, license } = expoTemplate;
  const pkgJson = {
    ...manifest,
    name: slug,
    scripts: { ...manifest.scripts, typecheck: 'tsc --noEmit' },
    dependencies: {
      ...NAVIGATION_DEPENDENCIES,
      ...(appConfig.tabBar?.list.length ? { '@react-navigation/bottom-tabs': '^7.22.0' } : {}),
      'react-native-safe-area-context': expoModules['react-native-safe-area-context'],
      'react-native-screens': expoModules['react-native-screens'],
      ...extraDependencies,
      ...manifest.dependencies,
    },
  };
  const infoPlist = extraPermissions?.ios;
  const permissions = extraPermissions?.android;
  files.push(
    { path: 'package.json', kind: 'config', content: formatJson(pkgJson) },
    { path: manifest.main, kind: 'code', content: entry },
    { path: '.gitignore', kind: 'config', content: gitignore },
    { path: 'EXPO_TEMPLATE_LICENSE.txt', kind: 'config', content: license },
    {
      path: 'app.json',
      kind: 'config',
      content: formatJson({
        expo: {
          ...app,
          name: appConfig.window.navigationBarTitleText || projectName,
          slug,
          platforms: ['ios', 'android'],
          ios: { ...app.ios, ...(infoPlist && Object.keys(infoPlist).length ? { infoPlist } : {}) },
          ...(permissions?.length ? { android: { permissions } } : {}),
        },
      }),
    },
    {
      path: 'tsconfig.json',
      kind: 'config',
      content: formatJson({
        ...tsconfig,
        compilerOptions: compilerOptionsWithSourceFlags(
          tsconfig.compilerOptions,
          sourceTsConfig,
          true,
        ),
        include: [manifest.main, 'App.tsx', 'src'],
      }),
    },
  );

  // Generate navigation router under src/generated/navigation/AppNavigator.tsx
  const routeByPath = new Map(appConfig.routes.map((r) => [r.pagePath, r]));
  const tabRoutes = (appConfig.tabBar?.list ?? []).flatMap(
    (item) => routeByPath.get(item.pagePath) ?? [],
  );
  const nonTabRoutes = appConfig.routes.filter((r) => !r.isTab);
  const entryRoute =
    appConfig.routes.find((r) => r.isEntry) ??
    (appConfig.entryPagePath
      ? appConfig.routes.find((r) => r.pagePath === appConfig.entryPagePath)
      : undefined) ??
    appConfig.routes[0];
  const initialRouteName =
    entryRoute && tabRoutes.some((t) => t.routeId === entryRoute.routeId)
      ? '__tabs__'
      : entryRoute?.routeId;

  const screenImports = appConfig.routes.map((r) => {
    const compName = toPascalCase(r.pagePath);
    return `import Screen${compName} from '../screens/${compName}';`;
  });

  const navLines: string[] = [
    "import { useEffect } from 'react';",
    "import { NavigationContainer, createNavigationContainerRef, CommonActions, StackActions } from '@react-navigation/native';",
    "import { createNativeStackNavigator } from '@react-navigation/native-stack';",
    ...(tabRoutes.length > 0
      ? ["import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';"]
      : []),
    "import { flushNavigatorBridge, registerNavigatorBridge } from '../runtime/adapters/navigation';",
    ...screenImports,
    '',
    'export type RootStackParamList = Record<string, Record<string, string> | undefined>;',
    'const tabIds = new Set<string>(' + JSON.stringify(tabRoutes.map((r) => r.routeId)) + ');',
    'function destination(name: string, params?: Record<string, string>) {',
    "  return tabIds.has(name) ? { name: '__tabs__', params: { screen: name, params } } : { name, params };",
    '}',
    'const Stack = createNativeStackNavigator<RootStackParamList>();',
    ...(tabRoutes.length > 0 ? ['const Tab = createBottomTabNavigator();'] : []),
    'export const navigationRef = createNavigationContainerRef<RootStackParamList>();',
    '',
  ];

  const looseNavigatorId =
    sourceTsConfig?.strict === false || sourceTsConfig?.strictNullChecks === false
      ? ' id={undefined}'
      : '';

  if (tabRoutes.length > 0) {
    navLines.push('function MainTabs() {');
    navLines.push('  return (');
    navLines.push(
      entryRoute?.isTab
        ? `    <Tab.Navigator${looseNavigatorId} initialRouteName=` + JSON.stringify(entryRoute.routeId) + '>'
        : `    <Tab.Navigator${looseNavigatorId}>`,
    );
    for (const r of tabRoutes) {
      const compName = toPascalCase(r.pagePath);
      const tabItem = appConfig.tabBar?.list.find((item) => item.pagePath === r.pagePath);
      const label = tabItem?.text ?? compName;
      navLines.push(
        `      <Tab.Screen name=${JSON.stringify(r.routeId)} component={Screen${compName}} options={{ title: ${JSON.stringify(label)} }} />`,
      );
    }
    navLines.push('    </Tab.Navigator>');
    navLines.push('  );');
    navLines.push('}');
    navLines.push('');
  }

  navLines.push('export function AppNavigator() {');
  navLines.push('  useEffect(() => {');
  navLines.push('    registerNavigatorBridge({');
  navLines.push('      isReady: () => navigationRef.isReady(),');
  navLines.push(
    "      pages() { return navigationRef.isReady() ? (navigationRef.getRootState()?.routes??[]).map(r => { if (r.name==='__tabs__') { const active = r.state?.routes[r.state.index??0]; return { route: active?.name??r.name, options: active?.params ?? {} }; } return { route: r.name, options: r.params ?? {} }; }) : []; },",
  );
  navLines.push('      navigate(routeId, params) {');
  navLines.push(
    '        if (navigationRef.isReady()) { if (tabIds.has(routeId)) navigationRef.resetRoot({ index: 0, routes: [destination(routeId, params)] }); else navigationRef.dispatch(StackActions.push(routeId, params)); }',
  );
  navLines.push('      },');
  navLines.push('      replace(routeId, params) {');
  navLines.push(
    '        if (navigationRef.isReady()) { if (tabIds.has(routeId)) navigationRef.resetRoot({ index: 0, routes: [destination(routeId, params)] }); else navigationRef.dispatch(StackActions.replace(routeId, params)); }',
  );
  navLines.push('      },');
      navLines.push('      goBack(delta) {');
      navLines.push('        if (navigationRef.isReady() && navigationRef.canGoBack()) {');
      navLines.push('          const count = Math.max(1, Math.floor(delta || 1));');
      navLines.push(
        '          if (count <= 1) navigationRef.goBack(); else navigationRef.dispatch(StackActions.pop(count));',
      );
      navLines.push('        }');
      navLines.push('      },');
  navLines.push('      switchTab(routeId) {');
  navLines.push(
    "        if (navigationRef.isReady()) navigationRef.dispatch(CommonActions.navigate({name:'__tabs__',params:{screen:routeId},pop:true}));",
  );
  navLines.push('      },');
  navLines.push('      reLaunch(routeId, params) {');
  navLines.push(
    '        if (navigationRef.isReady()) navigationRef.resetRoot({ index: 0, routes: [destination(routeId, params)] });',
  );
  navLines.push('      },');
  navLines.push('    });');
  navLines.push('  }, []);');
  navLines.push('');
  navLines.push('  return (');
  navLines.push('    <NavigationContainer ref={navigationRef} onReady={flushNavigatorBridge}>');
  navLines.push(
    initialRouteName
      ? `      <Stack.Navigator${looseNavigatorId} initialRouteName=${JSON.stringify(initialRouteName)}>`
      : `      <Stack.Navigator${looseNavigatorId}>`,
  );
  if (tabRoutes.length > 0) {
    navLines.push(
      `        <Stack.Screen name="__tabs__" component={MainTabs} options={{ headerShown: false }} />`,
    );
  }
  for (const r of nonTabRoutes) {
    const compName = toPascalCase(r.pagePath);
    const matchingPage = components.find(
      (c) => c.source === `${r.pagePath}.wxml` || c.source.endsWith(`/${r.pagePath}.wxml`),
    );
    const navStyle = matchingPage?.config.navigationStyle ?? appConfig.window.navigationStyle;
    const title =
      matchingPage?.config.navigationBarTitleText ??
      appConfig.window.navigationBarTitleText ??
      compName;
    const screenOpts =
      navStyle === 'custom'
        ? `{ headerShown: false, title: ${JSON.stringify(title)} }`
        : `{ title: ${JSON.stringify(title)} }`;
    navLines.push(
      `        <Stack.Screen name=${JSON.stringify(r.routeId)} component={Screen${compName}} options={${screenOpts}} />`,
    );
  }
  navLines.push('      </Stack.Navigator>');
  navLines.push('    </NavigationContainer>');
  navLines.push('  );');
  navLines.push('}');
  navLines.push('');

  files.push({
    path: 'src/generated/navigation/AppNavigator.tsx',
    kind: 'code',
    content: await formatTypeScript(navLines.join('\n'), 'AppNavigator.tsx'),
  });

  files.push(await generateAppProvider(hasUiHost));
  const gestures = Boolean(extraDependencies['react-native-gesture-handler']);
  const appTsx = [
    ...(gestures ? ["import { GestureHandlerRootView } from 'react-native-gesture-handler';"] : []),

    "import { SafeAreaProvider } from 'react-native-safe-area-context';",
    "import { AppNavigator } from './src/generated/navigation/AppNavigator';",
    "import { AppProvider } from './src/generated/app/AppProvider';",
    '',
    'export default function App() {',

    '  return (',
    ...(gestures ? ['<GestureHandlerRootView style={{flex:1}}>'] : []),
    '    <SafeAreaProvider>',
    '      <AppProvider>',
    '        <AppNavigator />',
    '      </AppProvider>',
    '    </SafeAreaProvider>',
    ...(gestures ? ['</GestureHandlerRootView>'] : []),
    '  );',
    '}',
    '',
  ].join('\n');

  files.push({
    path: 'App.tsx',
    kind: 'code',
    content: await formatTypeScript(appTsx, 'App.tsx'),
  });

  files.push({
    path: 'src/custom/README.md',
    kind: 'report',
    content:
      '# Custom User Area\n\nPlace manually maintained adapters, overrides, and wrappers here. Files in `src/custom/` are never overwritten after initial scaffold.\n',
  });

  return files;
}

/** App lifecycle bridge that exposes appStore to getApp() and runs onLaunch, onShow and onHide. */
export async function generateAppProvider(hasUiHost = false): Promise<GeneratedFile> {
  const uiImport = hasUiHost ? "import {WxUiHost} from '../runtime/components/ui-host';\n" : '';
  const uiBody = hasUiHost ? '<>{children}<WxUiHost /></>' : 'children';
  return {
    path: 'src/generated/app/AppProvider.tsx',
    kind: 'code',
    content: await formatTypeScript(
      `import {useEffect,useState,type ReactNode} from 'react';
import {AppState} from 'react-native';
import {AppContext} from '../runtime/adapters/app';
import {appStore} from './appStore';
${uiImport}interface AppEvents {onLaunch?(options:object):void;onShow?(options:object):void;onHide?():void}
const events=appStore as typeof appStore & AppEvents;
let launched=false;
export function AppProvider({children}:{children:ReactNode}){
 const [ready,setReady]=useState(false);
 useEffect(()=>{
   if(!launched){launched=true;events.onLaunch?.({});}
   let active=false;
   function update(next:boolean){
    if(next===active)return;active=next;
    if(next)events.onShow?.({});else events.onHide?.();
   }
   update(AppState.currentState!=='background'&&AppState.currentState!=='inactive');
   const subscription=AppState.addEventListener('change',s=>update(s==='active'));
   setReady(true);
   return ()=>subscription.remove();
 },[]);
 return <AppContext.Provider value={appStore}>{ready?${uiBody}:null}</AppContext.Provider>;
}`,
      'AppProvider.tsx',
    ),
  };
}
