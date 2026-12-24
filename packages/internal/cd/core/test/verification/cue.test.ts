import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	Cohort,
	HealthSourceKind,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
	VerificationSpecRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_STREAMS } from "../../src/events.js";
import {
	bodyObject,
	camp,
	clock,
	comparisonSpec,
	context,
	fid,
	json,
	MemoryEventStore,
	MINUTE,
	RecordingVerifyPort,
	ScriptedHealthSource,
	ScriptedTransport,
	samples,
	TENANT,
	thresholdSpec,
} from "../../src/testing/verification.js";
import {
	createVerificationCommands,
	createVerificationEngine,
	informVerificationSpec,
	parseVerificationSpec,
} from "../../src/verification/index.js";
import { jsonOf } from "../../src/verification/json.js";

const here = dirname(fileURLToPath(import.meta.url));
const schema = resolve(here, "../../data-models/verification.cue");

function findCue(): string | undefined {
	try {
		execFileSync("cue", ["version"], { stdio: "ignore" });
		return "cue";
	} catch {
		return undefined;
	}
}

const cue = findCue();
const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-verification-cue-"));
let written = 0;

function vets(definition: string, value: JsonValue | undefined): boolean {
	if (!cue) throw new Error("cue binary not found");
	written += 1;
	const file = join(scratch, `value-${written}.cue`);
	writeFileSync(
		file,
		`package verification\n\nvalue: ${definition} & ${JSON.stringify(value)}\n`,
	);
	try {
		execFileSync(cue, ["export", schema, file, "-e", "value"], {
			stdio: "pipe",
		});
		return true;
	} catch {
		return false;
	}
}

const specJson = (spec: ReturnType<typeof thresholdSpec>): JsonValue =>
	toJson(VerificationSpecRecordSchema, spec);

describe.skipIf(cue === undefined)(
	"verification.cue agrees with the parse boundary (skips with no cue binary: run scripts/dev/bootstrap.sh)",
	() => {
		it("vets every spec the parser accepts", () => {
			const custom = thresholdSpec();
			const health = custom.thresholds[0]?.query;
			if (!health) throw new Error("invalid metric fixture");
			health.source = HealthSourceKind.UNSPECIFIED;
			health.sourceRef = "private.metrics";
			const accepted = [
				custom,
				thresholdSpec(),
				comparisonSpec(),
				informVerificationSpec({ railDigest: `sha256:${"cd".repeat(32)}` }),
				thresholdSpec({
					probes: [
						{
							name: "health",
							urlRef: "https://api.example.com/healthz",
							minSuccessRatio: 0.9,
						},
					],
					suites: [{ suite: "smoke" }],
				}),
			];
			for (const spec of accepted) {
				expect(parseVerificationSpec(spec).ok).toBe(true);
				expect(vets("#VerificationSpecRecord", specJson(spec))).toBe(true);
			}
		});

		it("refuses what the parser refuses", () => {
			const refused = [
				create(VerificationSpecRecordSchema, {}),
				thresholdSpec({ progressDeadlineMs: BigInt(MINUTE) }),
				thresholdSpec({ maxErrorBudgetBurn: 2 }),
				thresholdSpec({ suites: [{ suite: "a" }, { suite: "a" }] }),
				thresholdSpec({
					probes: [{ name: "p", urlRef: "http://plain.example.com" }],
				}),
				comparisonSpec({
					comparisons: [
						{
							query: {
								name: "x",
								source: HealthSourceKind.EXTENSION_4,
								endpointRef: "https://api.datadoghq.com",
								query: "q",
							},
						},
					],
				}),
			];
			for (const spec of refused) {
				expect(parseVerificationSpec(spec).ok).toBe(false);
				expect(vets("#VerificationSpecRecord", specJson(spec))).toBe(false);
			}
		});

		it("vets the Started, EvidenceObserved and Completed bodies the engine records", async () => {
			const store = new MemoryEventStore();
			const time = clock();
			const source = new ScriptedHealthSource(
				HealthSourceKind.EXTENSION_1,
				({ cohort }) =>
					samples(
						cohort === Cohort.CANARY
							? [150, 151, 152, 153, 154, 155, 156, 157]
							: [100, 101, 102, 103, 104, 105, 106, 107],
					),
			);
			const engine = createVerificationEngine({
				store,
				tenant: TENANT,
				now: time.now,
				sources: [source],
				suites: new RecordingVerifyPort(),
				http: new ScriptedTransport(() => json(200, {})).transport,
			});
			const ctx = context(time.now);
			const id = await engine.start(
				{
					spec: comparisonSpec(),
					buildId: fid("sha256:f1"),
					campId: camp("camp-a"),
					cohortAware: true,
					deployment: {
						rolloutId: "rollout-a" as import("../../src/ports.js").RolloutId,
						setId: "set-a" as import("../../src/ports.js").SetId,
					},
				},
				ctx,
			);
			time.advance(10 * MINUTE);
			await engine.tick(ctx);
			const definitionFor = (type: string) =>
				type === "verification.Started"
					? "#VerificationStarted"
					: type === "rollout.EvidenceObserved"
						? "#EvidenceObservationRecord"
						: type === "verification.Completed"
							? "#VerificationResultRecord"
							: "#missing";
			const events = store.events(CD_STREAMS.verification(id));
			expect(events.length).toBeGreaterThan(2);
			for (const event of events)
				expect(
					vets(definitionFor(event.type), jsonOf(event.data)),
					event.type,
				).toBe(true);
			const completed = bodyObject(events[events.length - 1]?.data);
			expect(
				vets("#VerificationResultRecord", {
					...completed,
					verdict: "VERIFICATION_VERDICT_PASS",
					checks: [],
				}),
			).toBe(false);
		});

		it("vets the bodies of a re-run that is stopped by request and one that is superseded", async () => {
			const store = new MemoryEventStore();
			const time = clock();
			const campId = camp("camp-a");
			const buildId = fid("sha256:f1");
			let setId = "set-a";
			const deps = {
				store,
				tenant: TENANT,
				now: time.now,
				suites: new RecordingVerifyPort(),
				desired: {
					current: async () =>
						create(SetRecordSchema, { campId, buildId, setId }),
					status: async () =>
						create(ReconcileObservationRecordSchema, {
							campId,
							setId,
							status: ReconcileStatus.CONVERGED,
						}),
				},
			};
			const engine = createVerificationEngine({
				...deps,
				sources: [],
				http: new ScriptedTransport(() => json(200, {})).transport,
			});
			const commands = createVerificationCommands({
				...deps,
				authorizer: {
					authorize: async () => ({
						ok: true,
						value: { decisionId: "decision-1", proposalOnly: false },
					}),
				},
			});
			const ctx = context(time.now);
			const prior = await engine.start(
				{ spec: thresholdSpec(), buildId, campId, cohortAware: false },
				ctx,
			);
			time.advance(10 * MINUTE);
			await engine.tick(ctx);
			const rerun = async (idempotencyKey: string) => {
				const outcome = await commands.rerun(
					{ verificationId: prior, reason: "again", idempotencyKey },
					ctx,
				);
				if (!outcome.ok) throw new Error("re-run refused");
				return outcome.value;
			};
			const requested = await rerun("a");
			await commands.stop({ verificationId: requested, reason: "why" }, ctx);
			const superseded = await rerun("b");
			setId = "set-b";
			await engine.tick(ctx);
			for (const id of [requested, superseded]) {
				const [started, stopped, completed, ...rest] = store
					.events(CD_STREAMS.verification(id))
					.map((event) => jsonOf(event.data));
				expect(rest).toEqual([]);
				expect(vets("#VerificationStarted", started)).toBe(true);
				expect(vets("#VerificationStoppedRecord", stopped)).toBe(true);
				expect(vets("#VerificationResultRecord", completed)).toBe(true);
				const { decisionId, ...body } = bodyObject(stopped);
				expect(
					vets(
						"#VerificationStoppedRecord",
						decisionId ? body : { ...body, decisionId: "decision-1" },
					),
				).toBe(false);
			}
		});
	},
);
