// @ts-check
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

/** @type {import('eslint').Linter.FlatConfig[]} */
const config = [
  // ── Global ignores ──────────────────────────────────────────────────────────
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      '*.js',        // repo-root JS scripts (jest.config.js, _check.js, etc.)
      '*.cjs',
    ],
  },

  // ── All TypeScript files (no type-aware rules) ───────────────────────────────
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      // ── Recommended rules ──────────────────────────────────────────────────
      ...tsPlugin.configs['recommended'].rules,

      // ── Intentional relaxations with explicit justification ────────────────

      // `any` is used extensively in middleware and test helpers where the
      // Express/Jest types are deliberately widened; ban would require wide
      // refactoring outside this issue's scope.
      '@typescript-eslint/no-explicit-any': 'off',

      // Unused vars: flag real dead code but allow the leading-underscore
      // convention used throughout the codebase for intentionally ignored
      // parameters (e.g. Express error-handler 4-arg signatures).
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // `require()` is used in legacy config files and some dynamic-import
      // patterns; turning this off avoids churn outside the issue scope.
      '@typescript-eslint/no-require-imports': 'off',

      // Non-null assertions (!.) appear in test files against well-understood
      // values; keeping them as warnings surfaces new instances without
      // blocking CI.
      '@typescript-eslint/no-non-null-assertion': 'warn',
    },
  },

  // ── Production source files: type-aware rules ────────────────────────────────
  // Scoped separately because type-aware linting requires a tsconfig project
  // reference and is significantly slower; test files are excluded here to
  // keep CI feedback fast (tests run under ts-jest which does its own checks).
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
        // Allow files not explicitly listed in the tsconfig to still be
        // parsed with best-effort type information rather than failing.
        createDefaultProgram: true,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      // Catch fire-and-forget promises that swallow errors silently.
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
];

export default config;
