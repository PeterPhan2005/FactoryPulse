import tseslint from 'typescript-eslint';

export default [
  { ignores: ['**/dist/**','**/node_modules/**','test-results/**','playwright-report/**'] },
  ...tseslint.configs.recommended.map(rule => ({ ...rule, files: ['apps/**/*.{ts,tsx}', 'packages/**/*.ts'] })),
  { files: ['apps/**/*.{ts,tsx}','packages/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error',{ argsIgnorePattern:'^_' }],
      '@typescript-eslint/no-non-null-assertion': 'off',
    } },
  { files: ['tests/**/*.mjs','scripts/**/*.mjs'],rules:{'no-unreachable':'error','no-debugger':'error'} },
];
