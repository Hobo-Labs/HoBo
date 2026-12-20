import { z } from "zod";

const scope = z.enum(["all", "included", "excluded"]);
const permission = z.enum([
	"admin",
	"maintain",
	"write",
	"triage",
	"read",
	"none",
	"dependabot",
	"unknown",
]);
const repository = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/u);
const event = z.string().regex(/^[a-z_]{1,60}$/u);
const runId = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const attempt = z.number().int().positive().max(2147483647);
const target = {
	provider: z.string().regex(/^[a-z][a-z0-9-]{0,49}$/u),
	repository,
	visibility: z.enum(["public", "private"]),
	label: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.=+/-]{0,199}$/u),
};
const flag = z.boolean().optional();

export const RunnerAccessRequestSchema = z
	.strictObject({
		...target,
		event,
		fork: z.boolean(),
		runId: runId.optional(),
		attempt: attempt.optional(),
	})
	.refine(
		(job) => (job.runId === undefined) === (job.attempt === undefined),
		"Give both runId and attempt.",
	);

export const RunnerAccessObservationsSchema = z
	.array(
		z.strictObject({
			...target,
			ownerType: z.enum(["user", "organization"]),
			observedAt: z.iso.datetime({ offset: true }),
			installed: flag,
			repositorySelected: flag,
			enabled: flag,
			previouslyPublic: flag,
			waitlisted: flag,
			creditsAvailable: flag,
			sizeAvailable: flag,
			publicAllowed: flag,
			anyone: flag,
			runnerGroup: z
				.strictObject({
					repositories: scope.optional(),
					workflows: scope.optional(),
					allowPublic: flag,
				})
				.optional(),
			run: z
				.strictObject({
					runId,
					attempt,
					event,
					actor: permission.optional(),
					triggeringActor: permission.optional(),
					sameRepository: flag,
					authorListed: flag,
					starterListed: flag,
					authorsComplete: flag,
					authors: z.array(permission).min(1).max(2000).optional(),
				})
				.optional(),
		}),
	)
	.max(256);
export type RunnerAccessObservation = z.infer<
	typeof RunnerAccessObservationsSchema
>[number];
export type RunnerAccessRequest = z.infer<typeof RunnerAccessRequestSchema>;
