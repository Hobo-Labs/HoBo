import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const tlcJobs = Number(process.env.FORMAL_MODEL_JOBS ?? 2);
if (!Number.isInteger(tlcJobs) || tlcJobs < 1) throw new Error('FORMAL_MODEL_JOBS must be a positive count');

export function runTlc(jar: string, cwd: string, metadir: string, config: string, model: string): Promise<string> {
  const tmpdir = path.join(cwd, 'tmp');
  mkdirSync(tmpdir, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn('java', ['-XX:+UseParallelGC', `-Djava.io.tmpdir=${tmpdir}`, '-cp', jar, 'tlc2.TLC', '-workers', '1', '-fp', '0', '-metadir', metadir, '-config', config, model], { cwd });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', () => resolve(`${Buffer.concat(out).toString('utf8')}\n${Buffer.concat(err).toString('utf8')}`));
  });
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
