import type { Job } from "@hobo/ci-core";
import type { GithubTransport } from "./github.js";
import { GithubCiFile } from "./relay-answer/ci-file.js";
import { parseCiRunnerOrder } from "./runner-order-config.js";

const REMEMBER_MS = 5 * 60_000;
const RETRY_MS = 10_000;
const MAX_REPOSITORIES = 500;

export class DeclaredJobSize {
	private readonly known = new Map<
		string,
		Readonly<{ vcpus: number; untilMs: number }>
	>();

	constructor(
		private readonly github: GithubTransport,
		private readonly nowMs: () => number,
	) {}

	async vcpus(
		job: Pick<Job, "installationId" | "repository">,
	): Promise<number> {
		const key = `${job.installationId}:${job.repository.toLowerCase()}`;
		const found = this.known.get(key);
		if (found && this.nowMs() < found.untilMs) return found.vcpus;
		const { vcpus, forMs } = await this.read(job).then(
			(read) => ({ vcpus: read, forMs: REMEMBER_MS }),
			() => ({ vcpus: found?.vcpus ?? 0, forMs: RETRY_MS }),
		);
		this.known.delete(key);
		this.known.set(key, { vcpus, untilMs: this.nowMs() + forMs });
		const oldest = this.known.keys().next().value;
		if (this.known.size > MAX_REPOSITORIES && oldest !== undefined)
			this.known.delete(oldest);
		return vcpus;
	}

	private async read(
		job: Pick<Job, "installationId" | "repository">,
	): Promise<number> {
		const text = await new GithubCiFile(this.github, job.installationId).read(
			job.repository,
			undefined,
		);
		return text === undefined
			? 0
			: (parseCiRunnerOrder(text).order?.autoSizeVcpus ?? 0);
	}
}
