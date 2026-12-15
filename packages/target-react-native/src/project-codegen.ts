import {
  toPascalCase,
  type AppConfigIR,
  type CompileOptions,
  type ComponentIR,
  type GeneratedFile,
  type ScriptIR,
} from '@weapp-convertor/core';
import { formatJson, formatTypeScript } from './format.js';

export interface ProjectScaffoldInput {
  projectName: string;
  appConfig: AppConfigIR;
  appScript?: ScriptIR;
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

  if (options.profile !== 'integration') {
    const pkgJson = {
      name: projectName,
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
        react: '19.3.1',
        'react-native': '0.89.0',
        'react-native-safe-area-context': '^5.3.0',
        'react-native-screens': '^4.9.0',
        ...extraDependencies,
      },
      devDependencies: {
        '@types/react': '^19.3.0',
        typescript: '^6.0.0',
      },
    };

    files.push({
      path: 'package.json',
      kind: 'config',
      content: formatJson(pkgJson),
    });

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
            slug: projectName,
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
        include: ['App.tsx', 'src'],
      }),
    });
  }

  // Generate navigation router under src/generated/navigation/AppNavigator.tsx
  const tabRoutes = appConfig.routes.filter((r) => r.isTab);
  const nonTabRoutes = appConfig.routes.filter((r) => !r.isTab);
  const screenImports = appConfig.routes.map((r) => {
    const compName = toPascalCase(r.pagePath);
    return `import ${compName} from '../screens/${compName}';`;
  });

  const navLines: string[] = [
    "import { useEffect } from 'react';",
    "import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';",
    "import { createNativeStackNavigator } from '@react-navigation/native-stack';",
    ...(tabRoutes.length > 0
      ? ["import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';"]
      : []),
    "import { registerNavigatorBridge } from '../runtime/adapters/navigation';",
    ...screenImports,
    '',
    'export type RootStackParamList = Record<string, Record<string, string> | undefined>;',
    'const Stack = createNativeStackNavigator<RootStackParamList>();',
    ...(tabRoutes.length > 0 ? ['const Tab = createBottomTabNavigator();'] : []),
    'export const navigationRef = createNavigationContainerRef<RootStackParamList>();',
    '',
  ];

  if (tabRoutes.length > 0) {
    navLines.push('function MainTabs() {');
    navLines.push('  return (');
    navLines.push('    <Tab.Navigator>');
    for (const r of tabRoutes) {
      const compName = toPascalCase(r.pagePath);
      const tabItem = appConfig.tabBar?.list.find((item) => item.pagePath === r.pagePath);
      const label = tabItem?.text ?? compName;
      navLines.push(
        `      <Tab.Screen name=${JSON.stringify(r.routeId)} component={${compName}} options={{ title: ${JSON.stringify(label)} }} />`,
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
  navLines.push('      navigate(routeId, params) {');
  navLines.push('        if (navigationRef.isReady()) navigationRef.navigate(routeId, params);');
  navLines.push('      },');
  navLines.push('      replace(routeId, params) {');
  navLines.push(
    '        if (navigationRef.isReady()) navigationRef.reset({ index: 0, routes: [{ name: routeId, params }] });',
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
  navLines.push('        if (navigationRef.isReady()) navigationRef.navigate(routeId);');
  navLines.push('      },');
  navLines.push('      reLaunch(routeId, params) {');
  navLines.push(
    '        if (navigationRef.isReady()) navigationRef.reset({ index: 0, routes: [{ name: routeId, params }] });',
  );
  navLines.push('      },');
  navLines.push('    });');
  navLines.push('  }, []);');
  navLines.push('');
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
      `        <Stack.Screen name=${JSON.stringify(r.routeId)} component={${compName}} options={${screenOpts}} />`,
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

  if (options.profile !== 'integration') {
    const appTsx = [
      "import { useMemo } from 'react';",
      "import { SafeAreaProvider } from 'react-native-safe-area-context';",
      "import { AppNavigator } from './src/generated/navigation/AppNavigator';",
      "import { AppContext } from './src/generated/runtime/adapters/app';",
      '',
      'export default function App() {',
      '  const appInstance = useMemo(() => ({ globalData: {} }), []);',
      '  return (',
      '    <SafeAreaProvider>',
      '      <AppContext.Provider value={appInstance}>',
      '        <AppNavigator />',
      '      </AppContext.Provider>',
      '    </SafeAreaProvider>',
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
