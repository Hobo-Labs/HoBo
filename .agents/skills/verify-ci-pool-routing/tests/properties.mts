import { spawnSync } from 'node:child_process';
import path from 'node:path';
const files = ['scripts/test/pool-routing.property.test.ts', 'scripts/test/routing-regressions.property.test.ts', 'scripts/test/equal-capacity-routing.test.ts'];
const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--test', '--test-concurrency=1', ...files.map((file) => path.resolve(file))], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
