import type { CommandResult } from "@hobo/commands";
import {
	publishRelease,
	ReleaseVersionError,
	releasedApplicationNames,
	type releaseRejection,
	releaseStatuses,
	stopRelease,
} from "@hobo/control-plane";
import type { EventStore, PrincipalRef } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import {
	parseDeploymentRelease,
	parseReleaseStop,
} from "@hobo/policy/deployment-release";
import { z } from "zod";
import { parsedBy } from "./parsed-by.js";

export type ReleaseStore = Pick<EventStore, "read" | "append">;

const UNCHECKED = {
	"declaration-missing":
		"This build does not carry a declaration that names its release record, so it cannot be checked against the release records of this host.",
	"check-failed":
		"The release records of this host or the declaration of this build could not be read, so the release check did not run.",
} as const;

export function releaseUnchecked(
	deploymentId: string,
	cause: keyof typeof UNCHECKED,
): ReturnType<typeof releaseRejection> {
	const reason = UNCHECKED[cause];
	return {
		reason,
		remediations: [
			{
				resource: deploymentId,
				code: `release.${cause}`,
				requiredPort: "*",
				requiredFeatures: [],
				missing: [],
				remediation: reason,
			},
		],
	};
}

const Operation = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("publish"),
		record: parsedBy(parseDeploymentRelease),
	}),
	z.strictObject({
		action: z.literal("stop"),
		application: z.string(),
		cause: z.enum(["cross-owner-exposure", "unexpected-charge", "operator"]),
		reportedBy: z.string(),
		detail: z.string(),
	}),
	z.strictObject({ action: z.literal("status") }),
]);

const BILLING_ACTOR: PrincipalRef = { kind: "service", id: "hobo:billing" };

export async function stopReleasesForCharge(
	store: ReleaseStore,
	detail: string,
	nowMs: number,
): Promise<string[]> {
	const open = (await releaseStatuses(store, nowMs)).filter(
		({ record, stop }) =>
			record?.switch === "on" && (stop?.version ?? -1) < record.version,
	);
	for (const { application } of open)
		await stopRelease(
			store,
			{
				application,
				cause: "unexpected-charge",
				reportedBy: BILLING_ACTOR.id,
				detail,
			},
			BILLING_ACTOR,
		);
	return open.map(({ application }) => application);
}

function refused(
	status: string,
	code: string,
	message: string,
	remediation: string,
): CommandResult {
	return {
		ok: false,
		status,
		code,
		message: `hobo broker release: ${message}`,
		remediation: [remediation],
		data: { command: "broker", subcommand: "release" },
	};
}

export async function releaseCommand(input: {
	readonly request: JsonValue;
	readonly store: ReleaseStore;
	readonly actor: PrincipalRef;
	readonly ownerAbsent: boolean;
	readonly nowMs: () => number;
}): Promise<CommandResult> {
	const { store, actor } = input;
	const parsed = Operation.safeParse(input.request);
	if (!parsed.success)
		return refused(
			"invalid_input",
			"HOBO_RELEASE_INVALID",
			z.prettifyError(parsed.error),
			"Fix the request document and retry.",
		);
	const operation = parsed.data;
	switch (operation.action) {
		case "publish":
			if (input.ownerAbsent)
				return refused(
					"owner_required",
					"HOBO_RELEASE_OWNER_REQUIRED",
					"an agent cannot publish a release record",
					"The owner publishes it with `hobo broker release` in their own terminal. An agent may send `stop` or `status`.",
				);
			try {
				await publishRelease(store, operation.record, actor);
			} catch (error) {
				if (error instanceof ReleaseVersionError)
					return refused(
						error.code,
						"HOBO_RELEASE_SUPERSEDED",
						error.message,
						"Read the current record with `status`, raise `version` and retry.",
					);
				throw error;
			}
			break;
		case "stop": {
			const { action: _action, ...stop } = operation;
			try {
				parseReleaseStop({ ...stop, version: 0 });
			} catch (error) {
				return refused(
					"invalid_input",
					"HOBO_RELEASE_INVALID",
					error instanceof Error ? error.message : "invalid stop",
					"Fix the request document and retry.",
				);
			}
			const known = await releasedApplicationNames(store);
			if (!known.includes(stop.application))
				return refused(
					"unknown_application",
					"HOBO_RELEASE_UNKNOWN",
					`this host has no release record for "${stop.application}", so nothing was stopped`,
					known.length > 0
						? `Applications with a record: ${known.join(", ")}.`
						: "Check that this is the host that deploys the application.",
				);
			await stopRelease(store, stop, actor);
			break;
		}
		case "status":
			break;
	}
	return {
		ok: true,
		status: operation.action,
		code: "HOBO_RELEASE",
		message: `hobo broker release: ${operation.action} done`,
		data: {
			command: "broker",
			subcommand: "release",
			releases: await releaseStatuses(store, input.nowMs()),
		},
	};
}
