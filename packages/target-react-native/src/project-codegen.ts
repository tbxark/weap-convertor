import {
  toPascalCase,
  type AppConfigIR,
  type CompileOptions,
  type ComponentIR,
  type GeneratedFile,
} from '@weapp-convertor/core';
import { formatJson, formatTypeScript } from './format.js';

export interface ProjectScaffoldInput {
  projectName: string;
  appConfig: AppConfigIR;
  components?: ComponentIR[];
  extraDependencies: Record<string, string>;
  extraPermissions?: {
    ios?: Record<string, string>;
    android?: string[];
  };
  options: CompileOptions;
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
    options,
  } = input;
  const files: GeneratedFile[] = [];
  const slug =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'weapp-app';

  if (options.profile !== 'integration') {
    const pkgJson = {
      name: slug,
      version: '1.0.0',
      private: true,
      main: 'index.ts',
      scripts:
        options.profile === 'expo'
          ? {
              start: 'expo start',
              android: 'expo start --android',
              ios: 'expo start --ios',
              typecheck: 'tsc --noEmit',
            }
          : {
              start: 'react-native start',
              android: 'react-native run-android',
              ios: 'react-native run-ios',
              typecheck: 'tsc --noEmit',
            },
      dependencies: {
        '@react-navigation/native': '^7.5.0',
        '@react-navigation/native-stack': '^7.21.0',
        ...(appConfig.tabBar && appConfig.tabBar.list.length > 0
          ? { '@react-navigation/bottom-tabs': '^7.22.0' }
          : {}),
        ...(options.profile === 'expo' ? { expo: '~58.0.0' } : {}),
        react: options.profile === 'expo' ? '19.3.0' : '19.3.1',
        'react-native': options.profile === 'expo' ? '0.88.2' : '0.89.0',
        'react-native-safe-area-context': '^5.3.0',
        'react-native-screens': '^4.9.0',
        ...extraDependencies,
      },
      devDependencies: {
        ...(options.profile === 'bare' && extraDependencies['react-native-reanimated']
          ? { '@react-native/babel-preset': '0.89.0' }
          : {}),
        '@types/react': '^19.3.0',
        typescript: '^6.0.0',
      },
    };

    files.push({
      path: 'package.json',
      kind: 'config',
      content: formatJson(pkgJson),
    });

    if (options.profile === 'bare' && extraDependencies['react-native-reanimated']) {
      files.push({
        path: 'babel.config.js',
        kind: 'config',
        content:
          "module.exports = { presets: ['module:@react-native/babel-preset'], plugins: ['react-native-worklets/plugin'] };\n",
      });
    }
    if (options.profile === 'expo') {
      const iosInfoPlist =
        extraPermissions?.ios && Object.keys(extraPermissions.ios).length > 0
          ? extraPermissions.ios
          : undefined;
      const androidPerms =
        extraPermissions?.android && extraPermissions.android.length > 0
          ? extraPermissions.android
          : undefined;
      files.push({
        path: 'app.json',
        kind: 'config',
        content: formatJson({
          expo: {
            name: appConfig.window.navigationBarTitleText ?? projectName,
            slug,
            version: '1.0.0',
            orientation: 'portrait',
            platforms: ['ios', 'android'],
            ...(iosInfoPlist ? { ios: { infoPlist: iosInfoPlist } } : {}),
            ...(androidPerms ? { android: { permissions: androidPerms } } : {}),
          },
        }),
      });
    }

    files.push({
      path: 'tsconfig.json',
      kind: 'config',
      content: formatJson({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ['index.ts', 'App.tsx', 'src'],
      }),
    });
  }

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
    "import { registerNavigatorBridge } from '../runtime/adapters/navigation';",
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

  if (tabRoutes.length > 0) {
    navLines.push('function MainTabs() {');
    navLines.push('  return (');
    navLines.push(
      entryRoute?.isTab
        ? '    <Tab.Navigator initialRouteName=' + JSON.stringify(entryRoute.routeId) + '>'
        : '    <Tab.Navigator>',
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
  navLines.push(
    "      pages() { return navigationRef.isReady() ? (navigationRef.getRootState()?.routes??[]).map(r => ({ route: r.name==='__tabs__' ? r.state?.routes[r.state.index??0]?.name??r.name:r.name, options: r.params })) : []; },",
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
  navLines.push('        if (navigationRef.isReady()) {');
  navLines.push(
    '          for (let i = 0; i < delta && navigationRef.canGoBack(); i++) navigationRef.goBack();',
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
  navLines.push('    <NavigationContainer ref={navigationRef}>');
  navLines.push(
    initialRouteName
      ? `      <Stack.Navigator initialRouteName=${JSON.stringify(initialRouteName)}>`
      : '      <Stack.Navigator>',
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

  files.push({
    path: 'src/generated/app/AppProvider.tsx',
    kind: 'code',
    content: await formatTypeScript(
      `import {useEffect,useState,type ReactNode} from 'react';
import {AppState} from 'react-native';
import {AppContext} from '../runtime/adapters/app';
import {appStore} from './appStore';
interface AppEvents {onLaunch?(options:object):void;onShow?(options:object):void;onHide?():void}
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
 return <AppContext.Provider value={appStore}>{ready?children:null}</AppContext.Provider>;
}`,
      'AppProvider.tsx',
    ),
  });
  if (options.profile !== 'integration') {
    const entry =
      options.profile === 'expo'
        ? [
            "import { registerRootComponent } from 'expo';",
            "import App from './App';",
            '',
            'registerRootComponent(App);',
          ]
        : [
            "import { AppRegistry } from 'react-native';",
            "import App from './App';",
            '',
            'AppRegistry.registerComponent(' + JSON.stringify(toPascalCase(slug)) + ', () => App);',
          ];
    files.push({
      path: 'index.ts',
      kind: 'code',
      content: await formatTypeScript(entry.join('\n'), 'index.ts'),
    });

    const gestures = Boolean(extraDependencies['react-native-gesture-handler']);
    const appTsx = [
      ...(gestures
        ? ["import { GestureHandlerRootView } from 'react-native-gesture-handler';"]
        : []),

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
  }

  return files;
}
