// Runs the MongoDB integration suites against the real Atlas cluster (6c, D-071/D-075).
// Tests run only in a spectra_test* database (enforced by @spectra/database/testing).
// Bypasses the Turborepo cache so results are always fresh. Prints no secrets.
//   pnpm test:atlas            (database, core and auth suites)
//   pnpm test:atlas core       (one package)
import { spawnSync } from 'node:child_process';

const all = ['database', 'core', 'auth'];
const pick = process.argv.slice(2);
const packages = pick.length ? pick : all;
// SPECTRA_ATLAS_RUNNER: the test harness refuses Atlas mode without it (packages one at a time).
const env = {
  ...process.env,
  SPECTRA_TEST_DB: 'atlas',
  SPECTRA_ATLAS_RUNNER: '1',
  NODE_ENV: 'test',
};
let failed = 0;
for (const name of packages) {
  if (!all.includes(name)) {
    console.error(`unknown package "${name}" (use ${all.join(', ')})`);
    process.exit(2);
  }
  const started = Date.now();
  console.log(`\n=== @spectra/${name} against Atlas (spectra_test) ===`);
  const r = spawnSync('pnpm', ['--filter', `@spectra/${name}`, 'exec', 'vitest', 'run'], {
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  console.log(
    `=== @spectra/${name}: exit ${r.status} in ${Math.round((Date.now() - started) / 1000)} s ===`,
  );
  if (r.status !== 0) failed += 1;
}
process.exit(failed ? 1 : 0);
