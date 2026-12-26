/**
 * One directory per vitest run that holds every test file's throwaway
 * `HOBO_HOME` (`test/setup/isolate-hobo-home.ts`), removed when the run ends.
 *
 * A file's own `afterAll` cannot do it. Vitest runs none for a file whose every
 * test is skipped, or one that fails to load, and a timer, promise or child that
 * outlives its file can still write. Keeping every file's home until the run
 * ends, and never unsetting `HOBO_HOME`, means such a write lands in a directory
 * that exists, never in the developer's real `~/.hobo`, and is removed with the
 * rest.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Names the run's root for the setup file; workers inherit it from this process. */
export const HOMES_ROOT_ENV = "HOBO_TEST_HOMES";

export const DELIBERATE_HOME_ENV = "HOBO_TEST_HOBO_HOME";

export const WORKER_HOME_ENV = "HOBO_TEST_WORKER_HOME";

const TEMPORARY_DIRECTORY_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

const TRAVERSABLE_BY_OTHER_USERS = 0o711;

export default function setup(): () => void {
	const root = mkdtempSync(join(tmpdir(), "ht-"));
	chmodSync(root, TRAVERSABLE_BY_OTHER_USERS);
	const inherited = TEMPORARY_DIRECTORY_VARIABLES.map(
		(name) => [name, process.env[name]] as const,
	);
	process.env[HOMES_ROOT_ENV] = root;
	for (const name of TEMPORARY_DIRECTORY_VARIABLES) process.env[name] = root;
	return () => {
		for (const [name, value] of inherited) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	};
}
