/* oxlint-disable anti-slop/no-runtime-typeof */
import { createHash } from "node:crypto";
import { type JobPort, parseJobSubmitRequest } from "@hobo/core/job";
import type * as Wit from "@hobo/runtime-wit/job";
import { synchronousResult } from "./synchronous-result.js";

export interface JobWitHost {
	readonly submit: typeof Wit.submit;
	readonly revoke: () => void;
}

export function createJobWitHost(
	port: JobPort,
	options: Readonly<{
		maxInFlight: number;
		timeoutMs: number;
		verify: (attemptId: string) => boolean;
	}>,
): JobWitHost {
	const { maxInFlight, timeoutMs, verify } = options;
	const submit = port.submit;
	const invoke = submit.bind(port);
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	)
		throw new RangeError("invalid job host limits");
	let active = 0;
	let revoked = false;
	let quarantined = false;
	const permitted = (id: string) => {
		try {
			if (revoked || quarantined || port.submit !== submit) return false;
			const decision: unknown = synchronousResult(verify(id));
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			)
				quarantined = true;
			return decision === true && port.submit === submit;
		} catch {
			return false;
		}
	};
	const unknown = (id: string): Wit.SubmitOutcome => ({
		tag: "unknown",
		val: id,
	});
	return Object.freeze({
		async submit(request: Wit.SubmitRequest): Promise<Wit.SubmitOutcome> {
			let input: ReturnType<typeof parseJobSubmitRequest>;
			try {
				input = parseJobSubmitRequest(request);
			} catch {
				return { tag: "rejected", val: "invalid-argument" };
			}
			const id = input.attemptId;
			if (!permitted(id)) return { tag: "rejected", val: "unauthorized" };
			if (active >= maxInFlight) return { tag: "rejected", val: "capacity" };
			const digest = createHash("sha256").update(input.payload).digest("hex");
			active++;
			const completion = Promise.resolve()
				.then(() =>
					permitted(id)
						? invoke(input)
						: { status: "rejected" as const, code: "unauthorized" as const },
				)
				.then(
					(outcome): Wit.SubmitOutcome => {
						try {
							if (
								!permitted(id) ||
								createHash("sha256").update(input.payload).digest("hex") !==
									digest
							)
								return unknown(id);
							if (
								outcome.status === "rejected" &&
								[
									"invalid-argument",
									"unauthorized",
									"capacity",
									"unavailable",
								].includes(outcome.code)
							)
								return { tag: "rejected", val: outcome.code };
							if (
								outcome.status !== "accepted" ||
								outcome.attemptId !== id ||
								typeof outcome.receipt !== "string" ||
								outcome.receipt.length < 1 ||
								outcome.receipt.length > 256
							)
								return unknown(id);
							return {
								tag: "accepted",
								val: { attemptId: id, receipt: outcome.receipt },
							};
						} catch {
							return unknown(id);
						}
					},
					() => unknown(id),
				)
				.finally(() => {
					active--;
				});
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<Wit.SubmitOutcome>((resolve) => {
				timer = setTimeout(() => resolve(unknown(id)), timeoutMs);
			});
			const result = await Promise.race([completion, deadline]);
			if (timer !== undefined) clearTimeout(timer);
			return result;
		},
		revoke() {
			revoked = true;
		},
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
