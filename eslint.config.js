// eslint.config.js
// Flat config equivalent of .eslintrc.json (CommonJS format)
const tseslint = require('typescript-eslint');
const globals = require('globals');

module.exports = [
  // Global ignore patterns (equivalent to ignorePatterns)
  {
    // lib/web-sim: Emscripten-generated simulator engine (scripts/build-web-engine.js)
    // packages/honeydesigner/generate.mjs: npm 包 prepack 从 dist/generate-tool 拷入的构建产物
    // packages/honeydesigner/web: npm 包 prepack 从 dist/web 拷入的 Web 设计器产物
    ignores: [
      'node_modules', 'out', 'dist', '.vscode-test', '**/*.d.ts', 'lib/web-sim',
      'packages/honeydesigner/generate.mjs',
      'packages/honeydesigner/web',
    ],
  },

  // Equivalent of "extends: eslint:recommended"
  tseslint.configs.eslintRecommended,

  // Equivalent of "extends: plugin:@typescript-eslint/recommended"
  ...tseslint.configs.recommended,

  // Equivalent of env, parserOptions, settings, and custom rules
  {
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: 'module',
      globals: {
        ...globals.es2021,
        ...globals.node,
        ...globals.browser,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-var-requires': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-case-declarations': 'off',
      'prefer-const': 'off',
      'no-control-regex': 'off',
      'no-useless-escape': 'off',
      'no-empty': 'off',
      'no-console': 'off',
    },
  },

  // Jest test files (src/test/jest/**): expose jest globals (describe/it/expect/...)
  {
    files: ['src/test/jest/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.jest,
      },
    },
  },
];
