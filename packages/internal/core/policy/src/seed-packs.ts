import {
	CONTROL_EVIDENCE_PACK_SCHEMA,
	type ControlEvidencePack,
	parseControlEvidencePack,
} from "./control-evidence-pack.js";

/**
 * SOC 2 Trust Services Criteria seed. Evidence reuses the NIST seed's refs
 * plus connection revocation (`connection.Revoked`, @hobo/identity) and
 * migration snapshots (`migration.SnapshotTaken`, @hobo/trails).
 */
export const SOC2_SEED_PACK: ControlEvidencePack = parseControlEvidencePack({
	schema: CONTROL_EVIDENCE_PACK_SCHEMA,
	framework: "SOC 2 Trust Services Criteria",
	version: "2017-seed",
	controls: [
		{
			controlId: "CC6.1",
			title: "Logical access security",
			status: "implemented",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:policy.Decided" },
				{ kind: "event-stream", ref: "event-stream:gatekeeper.Decided" },
				{ kind: "gate", ref: "gate:capability-grants" },
			],
		},
		{
			controlId: "CC6.3",
			title: "Access removal on role change or termination",
			status: "partial",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:connection.Revoked" },
				{ kind: "retention", ref: "retention:credential-audit-never-compact" },
			],
		},
		{
			controlId: "CC7.2",
			title: "System monitoring for anomalies",
			status: "partial",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:journal-append-only" },
				{ kind: "artifact", ref: "artifact:ocsf-export" },
			],
		},
		{
			controlId: "CC8.1",
			title: "Change management",
			status: "implemented",
			evidence: [
				{ kind: "gate", ref: "gate:can-deploy" },
				{ kind: "event-stream", ref: "event-stream:gatekeeper.Decided" },
			],
		},
		{
			controlId: "A1.2",
			title: "Recovery of infrastructure and data",
			status: "implemented",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:migration.SnapshotTaken" },
			],
		},
		{
			controlId: "C1.1",
			title: "Identification of confidential information",
			status: "partial",
			evidence: [{ kind: "gate", ref: "gate:residency-policy" }],
		},
		{
			controlId: "P4.2",
			title: "Retention of personal information",
			status: "implemented",
			evidence: [
				{ kind: "retention", ref: "retention:credential-audit-never-compact" },
			],
		},
		{
			controlId: "CC4.1",
			title: "Ongoing and separate evaluations",
			status: "partial",
			evidence: [{ kind: "artifact", ref: "artifact:conformance-report" }],
		},
	],
} satisfies ControlEvidencePack);

export const GDPR_SEED_PACK: ControlEvidencePack = parseControlEvidencePack({
	schema: CONTROL_EVIDENCE_PACK_SCHEMA,
	framework: "GDPR",
	version: "2016/679-seed",
	controls: [
		{
			controlId: "Art.5(1)(f)",
			title: "Integrity and confidentiality",
			status: "implemented",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:policy.Decided" },
				{ kind: "gate", ref: "gate:capability-grants" },
			],
		},
		{
			controlId: "Art.17",
			title: "Right to erasure",
			status: "partial",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:subject.ErasureRequested" },
			],
		},
		{
			controlId: "Art.30",
			title: "Records of processing activities",
			status: "implemented",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:journal-append-only" },
			],
		},
		{
			controlId: "Art.32",
			title: "Security of processing",
			status: "implemented",
			evidence: [
				{ kind: "gate", ref: "gate:can-deploy" },
				{ kind: "retention", ref: "retention:credential-audit-never-compact" },
			],
		},
		{
			controlId: "Art.25",
			title: "Data protection by design and by default",
			status: "partial",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:gatekeeper.Decided" },
				{ kind: "gate", ref: "gate:residency-policy" },
			],
		},
		{
			controlId: "Art.44",
			title:
				"Transfers on the basis of adequacy (residency policy pack hobo.policy.residency/v1)",
			status: "partial",
			evidence: [
				{ kind: "event-stream", ref: "event-stream:gatekeeper.Decided" },
				{ kind: "gate", ref: "gate:residency-policy" },
			],
		},
		{
			controlId: "Art.33",
			title: "Notification of personal data breach",
			status: "partial",
			evidence: [{ kind: "artifact", ref: "artifact:ocsf-export" }],
		},
	],
} satisfies ControlEvidencePack);
