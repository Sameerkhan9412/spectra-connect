/** Module boundary rules (NFR-021, LLD §1). Run: pnpm deps:check */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'packages-must-not-import-apps',
      comment: 'Shared packages are independent of the apps that use them.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'apps-must-not-import-each-other',
      severity: 'error',
      from: { path: '^apps/web/' },
      to: { path: '^apps/worker/' },
    },
    {
      name: 'worker-must-not-import-web',
      severity: 'error',
      from: { path: '^apps/worker/' },
      to: { path: '^apps/web/' },
    },
    {
      name: 'billing-math-is-pure',
      comment: 'Money math must not depend on I/O packages.',
      severity: 'error',
      from: { path: '^packages/billing-math/' },
      to: { path: '^(packages/(database|logger|config)/|node_modules/(mongoose|bullmq|pino))' },
    },
    {
      name: 'no-test-code-in-production',
      severity: 'error',
      from: {
        path: '^(apps|packages)/',
        pathNot: '\\.(test|spec)\\.ts$|/e2e/|/testing/|vitest\\.config',
      },
      to: { path: '(mongodb-memory-server|/testing/)' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(node_modules|\\.next|dist|coverage)' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: { extensions: ['.ts', '.tsx', '.js', '.mjs'] },
  },
};
