# Third-Party Notices

This project uses the following trusted open-source npm packages:

- `@babel/parser`, `@babel/traverse`, `@babel/types`, `@babel/generator` (MIT)
- `htmlparser2` & `domhandler` (MIT)
- `postcss`, `postcss-selector-parser`, `postcss-value-parser` (MIT)
- `css-to-react-native` (MIT)
- `less` (Apache-2.0)
- `sass` (MIT)
- `rolldown` (MIT)
- `prettier` (MIT)
- `fflate` (MIT)
- `create-expo-app` and `expo-template-blank-typescript` (MIT, Copyright 2015-present 650 Industries, Inc.). The generated app includes the template license in `EXPO_TEMPLATE_LICENSE.txt`.
- `zod` (MIT)
- `commander` (MIT)
- `tinyglobby` (MIT)
- `chokidar` (MIT)
- `react`, `react-dom`, `vite`, `@vitejs/plugin-react` (MIT)
- `typescript` (Apache-2.0), `vitest` (MIT), `eslint` (MIT)

## Upstream Reference (ADR-001)

- Reference architecture & semantic inspirations: NervJS/taro (`packages/taroize`, `@tarojs/rn-style-transformer`, `@tarojs/with-weapp`) — MIT License.
- No Taro runtime or `taroize.parse()` global compiler state is embedded or emitted into generated React Native output.
