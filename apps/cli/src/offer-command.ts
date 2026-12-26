import {
	COST_BOOK_FILE,
	type CommandModule,
	type CommandResult,
	loadProjectManifest,
	monthlyCostAfterCredit,
	projectCosts,
	type YardRuntime,
} from "@hobo/commands";
import { quoteShellString } from "@hobo/core/source-literals";
import {
	acceptOffer,
	type DedicatedServerTerms,
	type DeploymentOffer,
	declineOffer,
	type OfferGuestLease,
	type OfferSigner,
	offerDigest,
	verifyAcceptance,
} from "@hobo/manifest-recipes";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { resolveAgentPrincipal } from "./credential-presenter.js";
import { usd } from "./dedicated-server-setup.js";
import { isJsonString } from "./json.js";
import {
	type OfferAuthority,
	OfferOwnerError,
	ownerOfferAuthority,
	pinOfferOwner,
	withdrawalHolds,
} from "./offer-authority.js";
import {
	decisionSummary,
	deploymentOf,
	type OfferDecision,
	type OfferDeployment,
	type OfferProject,
	projectFlags,
	readOfferJournal,
	recordOfferDecision,
	unconfirmedDeployment,
} from "./offer-journal.js";
import { loadOfferProposal, type OfferProposal } from "./offer-proposal.js";

const OWNER_DECISIONS: ReadonlySet<string> = new Set([
	"accept",
	"decline",
	"withdraw",
]);

function isEpochMillis(value: string | true | undefined): value is string {
	return isJsonString(value) && /^\d{1,15}$/u.test(value);
}

export interface OfferCommandDeps {
	readonly runtime: YardRuntime;
	readonly now?: () => number;
	readonly env?: NodeJS.ProcessEnv;
	readonly ownerAbsent?: boolean;
	readonly loadManifest?: typeof loadProjectManifest;
}

type TrialCost =
	| { readonly ok: true; readonly monthlyCost: string | undefined }
	| { readonly ok: false; readonly refusal: CommandResult };

async function costAfterTrial(
	projectDir: string,
	offer: DeploymentOffer,
	loadManifest: typeof loadProjectManifest,
): Promise<TrialCost> {
	const manifest =
		offer.guestLeases.length > 0 && !rentsServer(offer)
			? await loadManifest(projectDir).catch(() => null)
			: null;
	if (manifest === null) return { ok: true, monthlyCost: undefined };
	try {
		const costs = await projectCosts(projectDir, manifest, {
			now: offer.issuedAtMs,
		});
		return {
			ok: true,
			monthlyCost:
				costs === undefined ? undefined : monthlyCostAfterCredit(costs),
		};
	} catch (error) {
		const reason =
			error instanceof Error
				? "code" in error
					? String(error.code)
					: error.message
				: String(error);
		return {
			ok: false,
			refusal: {
				ok: false,
				status: "costs-invalid",
				code: "HOBO_OFFER_COSTS_INVALID",
				message: `hobo offer: the cost after the trial could not be read: ${reason}`,
				remediation: [`Correct ${COST_BOOK_FILE} and retry.`],
			},
		};
	}
}

export function formatGuestOfferReview(
	leases: readonly OfferGuestLease[],
	monthlyCost?: string,
) {
	if (!leases.length) return [];
	const localTime = new Intl.DateTimeFormat(undefined, {
		dateStyle: "medium",
		timeStyle: "long",
	});
	const cleanup = new Map([
		["delete", "Cleanup policy deletes unclaimed resources."],
		[
			"retain-until-provider-expiry",
			"The provider may retain resources until its own expiry.",
		],
		["transfer", "Retention requires a completed ownership transfer."],
		["migrate", "Keeping data requires a completed migration."],
	]);
	return [
		...leases.map((lease) => {
			const claimBy = new Date(lease.claimByMs);
			const deadline = Number.isFinite(claimBy.getTime())
				? `${claimBy.toISOString()} (${localTime.format(claimBy)} local time)`
				: "unavailable";
			const disposition =
				cleanup.get(lease.cleanupPolicy) ??
				"Check the resource cleanup policy.";
			return `${lease.yardId} claim deadline ${deadline}. ${disposition}`;
		}),
		monthlyCost === undefined
			? `Cost after the trial: unknown. Run \`hobo plan\` with a ${COST_BOOK_FILE} file to see an estimate or what it lacks.`
			: `Cost after the trial: about ${monthlyCost} each month on the hosting that \`hobo plan\` selects, estimated from ${COST_BOOK_FILE}.`,
		"Provider expiry and charges after the trial require separate verification. Confirm renewed terms before continuing.",
	];
}

const PREVIEW_SIGNER: OfferSigner = {
	algorithm: "unsigned",
	keyId: "unsigned",
	sign: () => "unsigned",
};

function unsignedPreview(
	offer: DeploymentOffer,
	monthlyCost: string | undefined,
): CommandResult {
	const { signature, ...unsignedOffer } = offer;
	const { payloadDigest: termsDigest } = signature;
	const review = {
		...offerTerms(offer),
		ownerCommand: `hobo offer ${quoteShellString(offer.recipeId)} --at ${offer.issuedAtMs}`,
	};
	return {
		ok: true,
		status: "previewed",
		code: "HOBO_OFFER_COMPILED",
		message: [
			`hobo offer ${offer.recipeId}: unsigned preview. Only the owner can sign and accept this offer.`,
			`Terms digest: ${termsDigest}`,
			...formatOfferTerms(review),
			`Owner review: run ${review.ownerCommand} in this project's directory with the same HoBo home.`,
			...formatGuestOfferReview(
				rentsServer(offer) ? [] : offer.guestLeases,
				monthlyCost,
			),
		].join("\n"),
		data: { command: "offer", termsDigest, review, offer: unsignedOffer },
	};
}

function usage(message: string, ...remediation: string[]): CommandResult {
	return {
		ok: false,
		status: "usage",
		code: "HOBO_OFFER_USAGE",
		message,
		remediation,
	};
}

function refused(
	code: string,
	message: string,
	remediation: readonly string[],
	data: NonNullable<CommandResult["data"]> = {},
): CommandResult {
	return {
		ok: false,
		status: "refused",
		code,
		message,
		remediation,
		data: { command: "offer", ...data },
	};
}

function instantText(ms: number): string {
	const instant = new Date(ms);
	return Number.isNaN(instant.getTime())
		? "unavailable"
		: instant.toISOString();
}

function ownerCommands(offer: DeploymentOffer, location: OfferProject) {
	const terms = `${quoteShellString(offer.recipeId)} --at ${offer.issuedAtMs} --digest ${offerDigest(offer)}`;
	const consent = offer.requiredConsents.length
		? ` --consent ${quoteShellString(offer.requiredConsents.join(","))}`
		: "";
	const where = projectFlags(location);
	return {
		issuer: offer.signature.keyId,
		acceptCommand: `hobo offer accept ${terms}${consent}${where}`,
		declineCommand: `hobo offer decline ${terms}${where}`,
	};
}

function rentsServer(offer: DeploymentOffer): boolean {
	return offer.placements.some(({ server }) => server);
}

function offerTerms(offer: DeploymentOffer) {
	const claims = rentsServer(offer) ? [] : offer.claimSummary.items;
	return {
		source: offer.sourceDisclosure,
		destination: offer.placements.map((placement) => ({
			capability: placement.capabilityRef,
			providerId: placement.providerId,
			product: placement.productDefinitionId,
			yard: placement.yardId,
			...(placement.server ? { server: placement.server } : undefined),
		})),
		persistence: offer.persistence,
		downgrades: offer.degradationNotices.map(({ kind, detail }) => ({
			kind,
			detail,
		})),
		access: {
			credentialCustody: offer.credentialCustody,
			afterClaim: claims.map((item) => ({
				providerId: item.providerId,
				creatorAuthority: item.creatorAuthorityAfterClaim,
			})),
		},
		estimatedSpend: {
			sponsoredCapMinorUnits: offer.sponsoredCostCapMinorUnits,
		},
		requiredConsents: offer.requiredConsents,
		claimDeadlines: claims.map((item) => ({
			claimId: item.claimId,
			providerId: item.providerId,
			deadline:
				item.deadlineMs === undefined ? null : instantText(item.deadlineMs),
		})),
		validUntil: instantText(offer.expiresAtMs),
	};
}

function formatServerTerms(server: DedicatedServerTerms): readonly string[] {
	return [
		`Server: one ${server.size} in ${server.region}, with at least ${server.minimumVcpus} CPUs, ${server.minimumMemoryMb} MB of memory and ${server.minimumDiskGb} GB of disk, running ${server.image}`,
		`Server price: up to ${usd(server.maximumUsdMicros)} for ${server.hours} hours, paid to the provider from your account. \`hobo up\` reads the current price first and creates nothing if it is higher.`,
		`Server end: the provider keeps billing after ${server.hours} hours until \`hobo down --delete\` deletes the server and its data.`,
		server.publicWeb
			? "Server access: anyone can reach TCP ports 80 and 443. No other inbound connection is allowed."
			: "Server access: no inbound connection is allowed.",
	];
}

function formatOfferTerms(
	review: ReturnType<typeof offerTerms>,
): readonly string[] {
	return [
		`Source: ${review.source}`,
		...review.destination.map(
			(place) =>
				`Destination: ${place.capability} on ${place.providerId} (${place.product}, Yard ${place.yard})`,
		),
		...review.destination.flatMap(({ server }) =>
			server ? formatServerTerms(server) : [],
		),
		`Persistence: ${review.persistence}`,
		...review.downgrades.map(
			({ kind, detail }) => `Downgrade: ${detail} (${kind})`,
		),
		`Access: ${review.access.credentialCustody} credential custody`,
		...review.access.afterClaim.map(
			(access) =>
				`Access after claim: HoBo authority on ${access.providerId} is ${access.creatorAuthority}`,
		),
		`Estimated spend: sponsor pays up to ${review.estimatedSpend.sponsoredCapMinorUnits} minor currency units. Provider charges are not included.`,
		`Required consents: ${review.requiredConsents.join(", ") || "none"}`,
		...review.claimDeadlines.map(
			(claim) =>
				`Claim deadline: ${claim.providerId} by ${claim.deadline ?? "no stated deadline"}`,
		),
		`Offer valid until: ${review.validUntil}`,
	];
}

function decided(
	decision: OfferDecision,
	deployment?: OfferDeployment,
): CommandResult {
	const summary = decisionSummary(decision);
	return {
		ok: true,
		status: summary.decision,
		code: "HOBO_OK",
		message: [
			`hobo offer ${summary.recipeId}: ${summary.decision}`,
			`Offer digest: ${summary.offerDigest}`,
			`Decision digest: ${summary.decisionDigest}`,
			`Decided by: ${summary.subjectRef}`,
			...(deployment
				? [
						`Deployment: ${deployment.deploymentId ?? "result not confirmed"} on ${deployment.target} (${deployment.outcome})`,
					]
				: []),
		].join("\n"),
		data: {
			command: "offer",
			...summary,
			record:
				decision.kind === "accepted" ? decision.acceptance : decision.decline,
			...(deployment ? { deployment } : undefined),
		},
	};
}

interface DecisionContext extends OfferProject {
	readonly nowMs: number;
}

function signedDecline(
	kind: "declined" | "withdrawn",
	offer: DeploymentOffer,
	authority: OfferAuthority,
	nowMs: number,
): OfferDecision {
	return {
		kind,
		offer,
		decline: declineOffer({
			offer,
			subjectRef: authority.owner.subjectRef,
			declinedAtMs: nowMs,
			signer: authority.signer,
		}),
	};
}

async function withdraw(context: DecisionContext): Promise<CommandResult> {
	const { home, nowMs } = context;
	const journal = await readOfferJournal(context);
	if (journal.decision === undefined)
		return refused(
			"HOBO_OFFER_NONE",
			"This project has no offer decision to withdraw.",
			[
				`Run \`hobo offer <recipe-id>${projectFlags(context)}\` to review an offer.`,
			],
		);
	if (nowMs < journal.decision.offer.issuedAtMs)
		return refused(
			"HOBO_OFFER_CLOCK_BEHIND",
			`This computer's clock is earlier than the offer's issue time, ${instantText(journal.decision.offer.issuedAtMs)}, so a withdrawal would not count.`,
			["Correct the clock, then withdraw the offer again."],
		);
	const authority = ownerOfferAuthority(home);
	pinOfferOwner(home, authority);
	if (
		journal.decision.kind === "withdrawn" &&
		withdrawalHolds(journal.decision, authority.owner, nowMs)
	)
		return decided(journal.decision);
	const decision = signedDecline(
		"withdrawn",
		journal.decision.offer,
		authority,
		nowMs,
	);
	await recordOfferDecision(context, journal, decision);
	return decided(decision);
}

async function decide(
	context: DecisionContext & {
		readonly action: "accept" | "decline";
		readonly proposal: OfferProposal;
		readonly issuedAtMs: number;
		readonly digest: string;
		readonly consents: readonly string[];
	},
): Promise<CommandResult> {
	const { home, nowMs, action, proposal } = context;
	const authority = ownerOfferAuthority(home);
	const compiled = proposal.compile(context.issuedAtMs, authority.signer);
	if (!compiled.ok) return compiled.refusal;
	const { offer } = compiled;
	const digest = offerDigest(offer);
	if (digest !== context.digest)
		return refused(
			"HOBO_OFFER_CHANGED",
			`hobo offer ${action}: the terms are no longer the ones you reviewed.`,
			[
				`Run \`hobo offer ${offer.recipeId}${projectFlags(context)}\` and review the current terms.`,
			],
			{ reviewedDigest: context.digest, offerDigest: digest },
		);
	const journal = await readOfferJournal(context);
	const current = journal.decision;
	if (
		current?.kind === (action === "accept" ? "accepted" : "declined") &&
		offerDigest(current.offer) === digest
	) {
		pinOfferOwner(home, authority);
		return decided(current, deploymentOf(journal, digest));
	}
	if (action === "decline") {
		if (nowMs < offer.issuedAtMs)
			return usage("hobo offer decline --at names a time in the future");
		pinOfferOwner(home, authority);
		const decision = signedDecline("declined", offer, authority, nowMs);
		await recordOfferDecision(context, journal, decision);
		return decided(decision, deploymentOf(journal, digest));
	}
	const pending = unconfirmedDeployment(journal);
	if (pending !== undefined && pending.offerDigest !== digest)
		return refused(
			"HOBO_OFFER_DEPLOYMENT_UNCONFIRMED",
			`An earlier offer was sent to ${pending.target} and its result was never confirmed. Accepting new terms could create a second deployment.`,
			[
				"If the earlier offer is still valid, run `hobo up` again to recover its deployment.",
				`Otherwise check ${pending.target} for a deployment, then run \`hobo offer withdraw${projectFlags(context)}\`.`,
			],
			{ offerDigest: digest, unconfirmed: pending },
		);
	const acceptance = acceptOffer({
		offer,
		subjectRef: authority.owner.subjectRef,
		acceptedAtMs: nowMs,
		consents: context.consents,
		signer: authority.signer,
	});
	const verdict = verifyAcceptance({
		acceptance,
		offer,
		catalogDigest: proposal.catalogDigest,
		nowMs,
		issuer: authority.owner,
		owner: authority.owner,
	});
	if (!verdict.valid)
		return refused(
			"HOBO_OFFER_NOT_ACCEPTABLE",
			`hobo offer accept: ${verdict.reasons.map((reason) => reason.detail).join("; ")}`,
			[
				`Run \`hobo offer ${offer.recipeId}${projectFlags(context)}\` for current terms and consents.`,
			],
			{ offerDigest: digest, reasons: verdict.reasons },
		);
	pinOfferOwner(home, authority);
	const decision: OfferDecision = { kind: "accepted", offer, acceptance };
	await recordOfferDecision(context, journal, decision);
	return decided(decision, deploymentOf(journal, digest));
}

export function createOfferCommand(
	deps: OfferCommandDeps,
): CommandModule<"offer"> {
	const now = deps.now ?? (() => Date.now());

	return {
		run: async ({ args, flags, context }) => {
			const action = args[0];
			if (action === undefined)
				return usage(
					"hobo offer <recipe-id>",
					"Run `hobo recipes list` to see configured recipes and available templates.",
				);
			const projectDir =
				context.projectDir ??
				(isJsonString(flags.cwd) && flags.cwd.length > 0
					? flags.cwd
					: context.cwd);
			const home =
				isJsonString(flags.home) && flags.home.length > 0
					? flags.home
					: defaultHoboHome();
			const { runtime } = deps;
			const ownerAbsent =
				deps.ownerAbsent === true ||
				resolveAgentPrincipal(deps.env ?? process.env) !== null;
			const decision = { projectDir, home, nowMs: now(), ownerAbsent };

			try {
				if (action === "status") {
					const journal = await readOfferJournal(decision);
					return journal.decision === undefined
						? {
								ok: true,
								status: "none",
								code: "HOBO_OK",
								message: "hobo offer: this project has no offer decision",
								data: { command: "offer", decision: null },
							}
						: decided(
								journal.decision,
								deploymentOf(journal, offerDigest(journal.decision.offer)),
							);
				}
				if (OWNER_DECISIONS.has(action) && ownerAbsent)
					return refused(
						"HOBO_OFFER_UNAUTHORIZED",
						`hobo offer ${action}: only the owner can decide an offer, and this session is not run by the owner directly.`,
						["Ask the owner to run the command in their own terminal."],
					);
				if (action === "withdraw") return await withdraw(decision);

				const deciding = action === "accept" || action === "decline";
				const recipeId = deciding ? args[1] : action;
				const { at, digest, consent } = flags.subcommandOptions ?? {};
				if (at !== undefined && !isEpochMillis(at))
					return usage(
						"hobo offer --at takes epoch milliseconds",
						"Pass --at as a whole number, such as --at 1767225600000.",
					);
				if (
					deciding &&
					(recipeId === undefined || at === undefined || !isJsonString(digest))
				)
					return usage(
						`hobo offer ${action} needs the recipe id, time and digest from the review.`,
						"Run `hobo offer <recipe-id>` and copy the command it prints.",
					);
				const issuedAtMs = at === undefined ? decision.nowMs : Number(at);
				const proposal = await loadOfferProposal({
					runtime,
					recipeId: recipeId ?? "",
					projectDir,
					home,
					evidenceAtMs: issuedAtMs,
				});
				if (!proposal.ok) return proposal.refusal;
				if (deciding)
					return await decide({
						...decision,
						action,
						proposal,
						issuedAtMs,
						digest: digest ?? "",
						consents: isJsonString(consent)
							? consent
									.split(",")
									.map((entry) => entry.trim())
									.filter((entry) => entry.length > 0)
							: [],
					});
				const compiled = proposal.compile(
					issuedAtMs,
					ownerAbsent ? PREVIEW_SIGNER : ownerOfferAuthority(home).signer,
				);
				if (!compiled.ok) return compiled.refusal;
				const { offer } = compiled;
				const cost = await costAfterTrial(
					projectDir,
					offer,
					deps.loadManifest ?? loadProjectManifest,
				);
				if (!cost.ok) return cost.refusal;
				const { monthlyCost } = cost;
				if (ownerAbsent) return unsignedPreview(offer, monthlyCost);
				const review = {
					...offerTerms(offer),
					...ownerCommands(offer, decision),
				};
				return {
					ok: true,
					status: "offered",
					code: "HOBO_OFFER_COMPILED",
					message: [
						`hobo offer ${offer.recipeId}: ${offer.claimSummary.actionCount} claim action(s) across ${offer.providers.length} provider(s)`,
						`Offer digest: ${offerDigest(offer)}`,
						`Terms digest: ${offer.signature.payloadDigest}`,
						`Issuer key: ${review.issuer}`,
						...formatOfferTerms(review),
						`Accept: ${review.acceptCommand}`,
						`Decline: ${review.declineCommand}`,
						...formatGuestOfferReview(
							rentsServer(offer) ? [] : offer.guestLeases,
							monthlyCost,
						),
					].join("\n"),
					data: {
						command: "offer",
						offerDigest: offerDigest(offer),
						termsDigest: offer.signature.payloadDigest,
						review,
						offer,
					},
				};
			} catch (error) {
				if (error instanceof OfferOwnerError)
					return refused(error.code, error.message, [
						"Use the owner key that decided earlier offers for this HoBo home.",
						"If that key is lost, delete claims/offer-owner.json in this HoBo home, then withdraw the offer.",
					]);
				throw error;
			}
		},
	};
}
