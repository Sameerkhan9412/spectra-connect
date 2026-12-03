// Root ESLint flat config for packages/* and apps/worker. apps/web has its own config (Next.js rules).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.turbo/**',
      'apps/web/**',
      '**/*.config.*',
      '.dependency-cruiser.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      'no-console': 'error',
    },
  },
  {
    // Tenant isolation (LLD §3.4, 5a F4): domain code may not bypass the Mongoose tenant guard
    // through native driver handles or change streams.
    files: ['packages/core/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[property.name=/^(collection|db|watch)$/]',
          message:
            'Native driver access bypasses the tenant guard. Use models, or the guarded wrapper in @spectra/database.',
        },
      ],
    },
  },
);
