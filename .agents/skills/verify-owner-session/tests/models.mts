import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER_INSTALLATION_CHECKS } from "../../../../apps/cli/src/owner-app-access.js";
import { OWNER_READ_ATTEMPTS } from "../../../../apps/cli/src/owner-device-failure.js";
import { createModelCheck } from "@hobo/model-check";

const scratch = mkdtempSync(join(tmpdir(), "hobo-owner-model-"));

function model(name: string) {
	const read = (extension: string) =>
		readFileSync(
			new URL("../models/" + name + "." + extension, import.meta.url),
			"utf8",
		);
	const source = read("tla");
	const config = read("cfg");
	const check = createModelCheck(scratch, name);
	return {
		config,
		mutate(label: string, invariant: string, before: string, after: string) {
			assert.equal(source.split(before).length, 2, label);
			check(label, source.replace(before, after), config, invariant);
		},
		witness(unreachable: string) {
			check(
				"Witness" + unreachable,
				source,
				config + "\nINVARIANT " + unreachable + "\n",
				unreachable,
			);
		},
	};
}

try {
	const exchange = model("OwnerExchange");
	assert.equal(
		Number(exchange.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_READ_ATTEMPTS,
	);
	exchange.mutate(
		"IgnoreLimit",
		"BoundedCalls",
		"calls + 1 = Limit",
		"calls = Limit",
	);
	exchange.mutate(
		"RepeatAction",
		"NoActionReplay",
		"~initial \\/ reply",
		"FALSE \\/ reply",
	);
	exchange.mutate(
		"ReissueDenied",
		"DoubleDenialStops",
		'first = "offline" /\\ reply',
		"TRUE /\\ reply",
	);
	exchange.mutate(
		"SkipLookup",
		"SecondPacket",
		'ELSE "recover"',
		'ELSE "submit"',
	);
	exchange.witness("NoLateProcessing");
	exchange.witness("NoRecoveredReply");
	exchange.witness("NoDoubleDenial");
	const recovery = model("OwnerRecovery");
	assert.equal(
		Number(recovery.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_READ_ATTEMPTS,
	);
	recovery.mutate(
		"PromptAgain",
		"ReuseOnly",
		'THEN phase ELSE "stopped"',
		'THEN phase ELSE "prompt"',
	);
	recovery.mutate(
		"KeepApproval",
		"FreshConsent",
		"host + 1 /\\ phase' = \"probe\" /\\ approved' = 0",
		"host + 1 /\\ phase' = \"probe\" /\\ approved' = approved",
	);
	for (const outcome of [
		"pendingReceipt",
		"absent",
		"wrongScope",
		"rotated",
		"corrupt",
		"deleted",
		"expired",
		"revoked",
		"denied",
		"cancelled",
	]) {
		recovery.mutate(
			"Trust" + outcome,
			"OnlyVerified",
			'IF result\' = "ready"',
			'IF result\' \\in {"ready", "' + outcome + '"}',
		);
	}
	recovery.mutate(
		"RetryAll",
		"OnlyTransient",
		'result\' \\in {"busy","pendingReceipt"} /\\ attempts',
		"attempts",
	);
	recovery.mutate(
		"RetryOverflow",
		"BoundedReads",
		"attempts < Limit - 1",
		"attempts < Limit",
	);
	for (const invariant of [
		"NoRestartSuccess",
		"NoExhaustion",
		"NoLateRevocation",
		"NoPendingRestart",
	])
		recovery.witness(invariant);

	recovery.mutate(
		"ReplayWrite",
		"NoReplay",
		'THEN "connected" ELSE "done"',
		'THEN "connected" ELSE "connected"',
	);
	recovery.witness("NoRecoveredWrite");
	const settlement = model("OwnerSettlement");
	settlement.mutate(
		"CertifyUnknown",
		"TerminalProof",
		'outcome # "unknown"',
		"TRUE",
	);
	settlement.mutate(
		"CertifyOrdinary",
		"TerminalProof",
		'writer = "prepared" /\\ outcome #',
		'writer # "legacy" /\\ outcome #',
	);
	settlement.mutate(
		"TrustNonceAlone",
		"ExactOnly",
		"Eligible ==\n    /\\ committed",
		"Eligible ==\n    /\\ TRUE",
	);
	for (const field of [
		"scope",
		"generation",
		"choice",
		"settings",
		"operation",
		"nonce",
		"corrupt",
	]) {
		settlement.mutate(
			"IgnoreMismatch" + field,
			"ExactOnly",
			'difference # "' + field + '"',
			"TRUE",
		);
	}
	for (const marker of ["uncertain", "cleanup"]) {
		settlement.mutate(
			"IgnoreMarker" + marker,
			"ExactOnly",
			'marker # "' + marker + '"',
			"TRUE",
		);
	}
	settlement.mutate(
		"UnlockAfterFailure",
		"KeepGuard",
		"held' = (cleanup' # \"durable\")",
		"held' = (cleanup' = \"refused\")",
	);
	settlement.mutate(
		"ReadWhileHeld",
		"ReadAfterCleanup",
		'IF held\' THEN "stopped"',
		'IF FALSE THEN "stopped"',
	);
	settlement.mutate(
		"ReplaySave",
		"NoReplay",
		"sends' = sends /",
		"sends' = sends + 1 /",
	);
	settlement.mutate(
		"NewGrant",
		"NoNewGrant",
		"grants' = grants",
		"grants' = grants + 1",
	);
	for (const invariant of [
		"NoVerifiedRecovery",
		"NoRefusalRecovery",
		"NoMissingProof",
		"NoLegacyHold",
		"NoCleanupFailure",
	])
		settlement.witness(invariant);

	const fallback = model("OwnerFallback");
	fallback.mutate(
		"ReleaseHistoricalHold",
		"IntactFence",
		"held' = held",
		"held' = FALSE",
	);
	for (const action of ["read", "login", "save", "replay"])
		fallback.mutate(
			"Local_" + action,
			"IntactFence",
			'localAction\' = "none"',
			"localAction' = \"" + action + '"',
		);
	fallback.mutate(
		"LateEntry",
		"StartupOnly",
		'reason = "startupReceiptMissing"',
		'reason \\in {"startupReceiptMissing", "lateReceiptMissing"}',
	);
	fallback.mutate(
		"SwitchMode",
		"StartupOnly",
		'mode = "pairIndependent" /\\ reason = "pristine"',
		'reason = "pristine"',
	);
	for (const reason of [
		"startupReceiptMissing",
		"storeSelected",
		"sessionActive",
		"grantPresent",
		"choiceRequired",
		"settingsChanged",
		"operationStarted",
		"suppliedKey",
		"scopeRefused",
		"readFailed",
	])
		fallback.mutate(
			"FreshWith_" + reason,
			"StartupOnly",
			'reason = "pristine"',
			'reason \\in {"pristine", "' + reason + '"}',
		);
	fallback.mutate(
		"TrustSameHost",
		"StartupOnly",
		'IF host = "independent"',
		'IF host # "unregistered"',
	);
	fallback.mutate(
		"TrustUnregistered",
		"StartupOnly",
		'IF host = "independent"',
		'IF host # "sameProfile"',
	);
	fallback.mutate(
		"ReuseConsent",
		"OwnerApproval",
		"IF consent' = mode",
		'IF consent\' \\in {"reuse", "pairIndependent"}',
	);
	for (const consent of ["declined", "expired", "otherRevision"])
		fallback.mutate(
			"TrustConsent_" + consent,
			"OwnerApproval",
			"IF consent' = mode",
			"IF consent' \\in {mode, \"" + consent + '"}',
		);
	for (const offer of [
		"missing",
		"native",
		"heldProfile",
		"wrongRole",
		"unverified",
		"refused",
		"wrongTarget",
		"staleApproval",
	])
		fallback.mutate(
			"Accept_" + offer,
			"VerifiedOffers",
			'IF offer\' = "verified"',
			'IF offer\' \\in {"verified", "' + offer + '"}',
		);
	fallback.mutate(
		"PartialProviders",
		"CompleteSet",
		"IF approved' = Roles",
		"IF approved' # {}",
	);
	fallback.mutate(
		"CarryPreviewGrant",
		"FreshSelection",
		"approved' = {}",
		'approved\' = {"github"}',
	);
	fallback.mutate(
		"IgnoreFreshHostChange",
		"Rechecked",
		'IF change\' = "none"',
		'IF change\' \\in {"none", "ownerStateChanged"}',
	);
	fallback.mutate(
		"IgnoreIsolationLoss",
		"Rechecked",
		'IF change\' = "none"',
		'IF change\' \\in {"none", "isolationLost"}',
	);
	fallback.mutate(
		"SkipRecheck",
		"Rechecked",
		'IF change\' = "none"',
		"IF TRUE",
	);
	fallback.mutate(
		"RepeatDelivery",
		"NoReplay",
		"dispatches + 1",
		"dispatches + 2",
	);
	fallback.mutate(
		"TrustUnknownPreview",
		"PreviewRequired",
		'IF preview\' = "qualified"',
		'IF preview\' # "failed"',
	);
	fallback.mutate(
		"TrustDifferentBuild",
		"SameBuild",
		'IF production\' = "sameBuild"',
		'IF production\' # "failed"',
	);
	fallback.mutate(
		"IgnoreMonitorConsent",
		"OwnerApproval",
		'monitor\' # "unapproved"',
		"TRUE",
	);
	fallback.mutate(
		"ReadWithoutRegistration",
		"MonitorAdmission",
		'IF monitor = "readOnly"',
		"IF TRUE",
	);
	fallback.mutate(
		"ReadAfterSessionChange",
		"MonitorAdmission",
		'IF change\' # "none"',
		'IF change\' # "none" /\\ (phase # "beforeRead" \\/ change\' # "session")',
	);
	fallback.mutate(
		"SkipFinalRecheck",
		"ReadOnlySuccess",
		'IF change\' # "none"',
		'IF change\' # "none" /\\ (phase = "beforeRead" \\/ response # "readyStateless")',
	);
	for (const outcome of [
		"wrongScope",
		"denied",
		"streaming",
		"revisionMismatch",
		"unavailable",
	])
		fallback.mutate(
			"TrustMonitor_" + outcome,
			"ReadOnlySuccess",
			'IF response = "readyStateless"',
			'IF response \\in {"readyStateless", "' + outcome + '"}',
		);
	fallback.mutate(
		"ImplicitRecheck",
		"ExplicitRecheck",
		'IF retry\' = "approved"',
		"IF TRUE",
	);
	fallback.mutate(
		"RedeployOnRecheck",
		"NoReplay",
		'IF retry\' = "approved" THEN "beforeRead"',
		'IF retry\' = "approved" THEN "check"',
	);
	for (const invariant of [
		"NoIndependentRelease",
		"NoFreshHostRelease",
		"NoFreshHostChange",
		"NoLostIsolation",
		"NoPartialRefusal",
		"NoLateCancellation",
		"NoLostPreview",
		"NoUnverifiedDelivery",
		"NoMonitorRetry",
		"NoRecoverableCheckout",
		"NoLateIsolationLoss",
	])
		fallback.witness(invariant);

	const handoff = model("OwnerHandoff");
	handoff.mutate(
		"RecoverAfterExpiry",
		"BoundReply",
		"Recover == /\\ active",
		"Recover == /\\ TRUE",
	);
	handoff.mutate(
		"RecoverAfterPoll",
		"BoundReply",
		"active /\\ awaiting\n",
		"active /\\ TRUE\n",
	);
	handoff.mutate("CrossPeer", "BoundReply", "peer' = epoch", "TRUE");
	handoff.mutate("DifferentBody", "BoundReply", "exactBody' = TRUE", "TRUE");
	handoff.mutate("StaleTicket", "RotatedTicket", "ticketUsed' = epoch", "TRUE");
	handoff.mutate(
		"RepeatAnswer",
		"OneAnswer",
		"answers = 0 /\\ answers'",
		"answers < 2 /\\ answers'",
	);
	handoff.witness("NoRecoveredRotation");

	const access = model("OwnerAppAccess");
	access.mutate(
		"TrustMismatchedHomepage",
		"UnverifiedDiscovery",
		'(phase\' = "request")',
		'(phase\' \\in {"request", "homepage"})',
	);
	access.witness("NoHomepageRepair");
	access.witness("NoVisibilityRepair");
	access.witness("NoRegistrationRepair");
	assert.equal(
		Number(access.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_INSTALLATION_CHECKS,
	);
	access.mutate(
		"AutomaticRenewal",
		"ExplicitRetry",
		'THEN "inspect" ELSE "decide"',
		'THEN "inspect" ELSE "request"',
	);
	access.mutate(
		"RetryRejectedReplacement",
		"ExplicitRetry",
		'THEN "request" ELSE "signed"',
		'THEN "request" ELSE "request"',
	);
	access.mutate(
		"DisabledStall",
		"DisabledFallback",
		'"disabled" THEN "signed"',
		'"disabled" THEN "decide"',
	);
	access.witness("NoSecondPollRetry");
	access.mutate(
		"UnboundedThrottle",
		"SameGrant",
		"retries < 2",
		"retries <= 2",
	);
	access.mutate(
		"IgnoreDenial",
		"DenialRespected",
		'reason # "denied"',
		"TRUE",
	);
	access.mutate(
		"RecheckExpired",
		"RecheckReason",
		"reason' \\in Rechecks",
		"reason' \\in (Rechecks \\cup {\"expired\"})",
	);
	access.mutate(
		"ExtraGrantCheck",
		"BoundedGrant",
		"checks' < Limit",
		"checks' <= Limit",
	);
	access.mutate(
		"SkipAppVerification",
		"SignedAuthority",
		"IF app' /\\ repo'",
		"IF repo'",
	);
	access.mutate(
		"SkipRepositoryCheck",
		"SignedAuthority",
		"IF app' /\\ repo'",
		"IF app'",
	);
	access.mutate(
		"SkipSaveConsent",
		"SaveConsent",
		"approved' = TRUE",
		"approved' = FALSE",
	);
	access.mutate(
		"LoseExpiryFence",
		"SessionFence",
		"active' = FALSE /\\ phase' = \"stopped\"",
		"active' = FALSE /\\ phase' = phase",
	);
	for (const invariant of [
		"NoRejectedRecovery",
		"NoDisabledSuccess",
		"NoExplicitRetry",
		"NoLastSuccess",
		"NoExhaustedFallback",
		"NoExpiredFallback",
		"NoTransientFallback",
		"NoTransientRetry",
		"NoConfigurationFallback",
		"NoRefreshedLookup",
	])
		access.witness(invariant);

	const relay = model("RelayAccess");
	relay.mutate(
		"AcceptChangedStore",
		"VerifiedAccess",
		'OTHER -> "stopped"',
		'OTHER -> "review"',
	);
	relay.mutate(
		"SkipReview",
		"ExplicitConsent",
		'IF pending THEN "review"',
		'IF pending THEN "write"',
	);
	relay.witness("NoRecovery");
	relay.witness("NoPromptFreeRecovery");

	const vercel = model("VercelAccess");
	vercel.mutate("TrustRefusal", "StoredReuse", "IF result' = \"valid\"", "IF TRUE");
	vercel.mutate("ReplaceOnRecheck", "DeviceConsent", "IF choice' = \"replace\"", "IF TRUE");
	vercel.mutate("ReissueGrant", "SingleGrant", 'THEN "verify" ELSE "stop"', 'THEN "device" ELSE "stop"');
	vercel.mutate("SaveUnverified", "VerifiedTarget", "IF result' = \"verified\"", "IF TRUE");
	vercel.mutate("RetryUnasked", "FreshRecheck", "IF directed' /\\", "IF TRUE /\\");
	for (const failure of ["changedEntry", "lostAuthority", "changedScope"])
		vercel.mutate(
			"Ignore" + failure,
			"FreshRecheck",
			"guard' = \"current\"",
			"guard' \\in {\"current\", \"" + failure + "\"}",
		);
	vercel.mutate("IgnoreStop", "StopFirst", "/\\ phase' = \"stop\"", "/\\ phase' = phase");
	vercel.witness("NoStoredRecovery");
	vercel.witness("NoTeamRetry");
	vercel.witness("NoProjectRetry");
	vercel.witness("NoRecoveredGrant");
	vercel.witness("NoHeldGrant");

	const save = model("VercelSave");
	save.mutate("SkipOwnership", "OwnershipFirst", "IF writable' THEN", "IF TRUE THEN");
	save.mutate("SkipTeamCheck", "VerifiedProject", "IF approved' THEN", "IF TRUE THEN");
	save.mutate("CountRefusal", "NoPhantomWrite", "held' = held", "held' = TRUE");
	save.mutate("DropHold", "KeepUncertain", "held' = ~matched'", "held' = FALSE");
	save.mutate("DuplicateSave", "OneDispatch", "sends + 1", "sends + 2");
	save.mutate("IgnoreReadback", "ConfirmedOnly", "IF matched' THEN \"final\" ELSE \"unknown\"", "IF TRUE THEN \"final\" ELSE \"unknown\"");
	save.mutate("RepeatGrant", "ReadOnlyRecovery", '{"verify","abandon"}', '{"device","abandon"}');
	save.mutate("AcceptMismatch", "ReadBeforeSuccess", "IF matched' /\\ ~held", "IF TRUE");
	assert.equal(
		Number(save.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_READ_ATTEMPTS,
	);
	save.mutate("RetryForever", "BoundedReads", "attempts' = Limit", "attempts' > Limit");
	save.mutate("FenceExisting", "NoPhantomHold", "held' = FALSE", "held' = TRUE");
	save.mutate(
		"FenceRejection",
		"RejectionSettled",
		"held' = ~ConfirmedRefusal(result')",
		"held' = TRUE",
	);
	save.mutate(
		"ReleaseAcceptedWrite",
		"AwaitReceipt",
		"held' = ~ConfirmedRefusal(result')",
		"held' = (result' \\notin {\"rejected\", \"accepted\"})",
	);
	for (const result of ["disconnected", "cancelled", "superseded"]) {
		save.mutate(
			"Release" + result,
			"UnresolvedDispatch",
			'reply = "rejected"',
			"reply \\in {\"rejected\", \"" + result + "\"}",
		);
	}
	save.mutate(
		"ReleaseReadRefusal",
		"KeepUncertain",
		"UNCHANGED <<writable, approved, sends, held, matched, method>>",
		"held' = FALSE /\\ UNCHANGED <<writable, approved, sends, matched, method>>",
	);
	save.mutate(
		"RetryUnknown",
		"RejectionOnly",
		'phase = "rejected" /\\ retry = "idle"',
		'phase \\in {"rejected","unknown"} /\\ retry = "idle"',
	);
	save.mutate(
		"RetryAutomatically",
		"OwnerDirected",
		"IF directed' THEN",
		"IF TRUE THEN",
	);
	for (const outcome of [
		"expiredGrant",
		"changedTarget",
		"changedEntry",
		"changedProject",
		"lostAuthority",
		"unavailable",
	]) {
		save.mutate(
			"RetryAfter" + outcome,
			"Revalidated",
			"IF recheck' = \"verified\"",
			"IF recheck' \\in {\"verified\",\"" + outcome + "\"}",
		);
	}
	save.witness("NoEligibleRetry");
	save.witness("NoDismissedRetry");
	save.witness("NoDeniedRetry");
	save.witness("NoRejectedCreate");
	save.witness("NoRejectedRotation");
	save.witness("NoDisconnect");
	save.witness("NoCancelledRefusal");
	save.witness("NoSupersededRefusal");
	save.witness("NoReadRefusal");
	save.witness("NoDelayedRead");
	save.witness("NoConcurrentCreate");
	save.witness("NoFailedFinalCheck");
	save.witness("NoLateReceipt");
	save.witness("NoAbandonedSave");
	save.witness("NoApprovedRefusal");
	save.witness("NoUnknownSave");
	save.witness("NoVerifiedSave");

	const delivery = model("PairedDelivery");
	delivery.mutate(
		"ReplayUncertain",
		"NoReplay",
		'TRUE /\\ phase\' = "closed"',
		'TRUE /\\ phase\' = "check"',
	);
	delivery.mutate(
		"IgnoreSession",
		"RequiresActiveSession",
		"IF active' THEN",
		"IF TRUE THEN",
	);
	delivery.mutate(
		"SkipPreview",
		"QualifiedBeforeProduction",
		'phase = "send" /\\ qualified',
		'phase = "send" /\\ TRUE',
	);
	delivery.mutate(
		"OtherBuild",
		"IdenticalBuild",
		"IF matched' THEN",
		"IF TRUE THEN",
	);
	delivery.witness("NoCorrectedPromotion");
	delivery.witness("NoLateAmbiguity");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
