import { join } from "node:path";
import { inputOrDefault, readEnvironment } from "@hobo/core/input";
import {
	checkWorkerJobPollMs,
	checkWorkerStoreKind,
} from "../_generated/cue/ghactions/parse.js";

export type WorkerStoreChoice = Readonly<{ kind: "sqlite"; path: string }>;

export interface WorkerStorePlan {
	readonly store: WorkerStoreChoice;
	readonly admission: "pull" | "push";
	readonly jobPollMs: number;
}

export function defaultWorkerDatabasePath(
	env: Readonly<Record<string, string | undefined>>,
	home: string,
): string {
	const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
	return join(dataHome, "hobo-ci", "worker.sqlite");
}

export function resolveWorkerStorePlan(
	env: Readonly<Record<string, string | undefined>>,
	home: string,
	admission: "pull" | "push" = "pull",
): WorkerStorePlan {
	inputOrDefault(
		"HOBO_CI_STORE",
		readEnvironment(env, "HOBO_CI_STORE", checkWorkerStoreKind),
		"sqlite",
	);
	const store: WorkerStoreChoice = {
		kind: "sqlite",
		path: env.HOBO_CI_WORKER_DB || defaultWorkerDatabasePath(env, home),
	};
	if (admission !== "pull" && admission !== "push")
		throw new Error("runnerRouting.box.jobAdmission must be pull or push");
	const jobPollMs = inputOrDefault(
		"HOBO_CI_JOB_POLL_MS",
		readEnvironment(env, "HOBO_CI_JOB_POLL_MS", checkWorkerJobPollMs, "number"),
		2_000,
	);
	return { store, admission, jobPollMs };
}
