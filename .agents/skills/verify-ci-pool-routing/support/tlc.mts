import { runModelCheckAsync } from '../../../../scripts/lib/model-check.mts';

export const tlcJobs = Number(process.env.FORMAL_MODEL_JOBS ?? 2);
if (!Number.isInteger(tlcJobs) || tlcJobs < 1) throw new Error('FORMAL_MODEL_JOBS must be a positive count');

export async function runTlc(cwd: string, metadir: string, config: string, model: string): Promise<string> {
  const result = await runModelCheckAsync(['-workers', '1', '-fp', '0', '-metadir', metadir, '-config', config, model], { cwd });
  if (result.error) throw result.error;
  return `${result.stdout}\n${result.stderr}`;
}

export async function bounded<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}
