import js from '@eslint/js'
import tseslint from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'

export default [
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
  },
  {
    ...js.configs.recommended,
    files: ['**/*.js'],
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      // Underscore-prefixed bindings are intentionally unused (e.g. stripping
      // keyHash via destructuring, Express handler signatures).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
      // TODO(ci): re-enable as 'error' — ~225 pre-existing `any` usages in src/
      // (excluding tests) predate the lint step added to CI in #1925.
      '@typescript-eslint/no-explicit-any': 'warn',
      // `declare global { namespace Express { ... } }` is the documented way
      // to augment Express request types.
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-node',
              message: 'ts-node is dropped in favour of tsx and ts-jest. Please do not import or use it.',
            },
            {
              name: 'better-sqlite3',
              message: 'SQLite has been removed. Use PostgreSQL via src/db/pool.ts instead.',
            },
          ],
        },
      ],
    },
  },
  {
    // Test suites run under Jest, which injects describe/it/expect/jest as
    // globals, and lean on loose typing for mocks and fixtures.
    files: ['src/**/*.test.ts', 'src/**/*.test.js', 'src/tests/**/*.ts', 'src/**/__tests__/**/*.ts', 'src/**/__mocks__/**/*.ts'],
    languageOptions: {
      globals: {
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        jest: 'readonly',
        beforeAll: 'readonly',
        beforeEach: 'readonly',
        afterAll: 'readonly',
        afterEach: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        setImmediate: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        __dirname: 'readonly',
        require: 'readonly',
        module: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
    },
  },
];
