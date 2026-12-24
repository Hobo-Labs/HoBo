import type {
	HumanDecision,
	OnCallResponder,
	PageOutcome,
	PageReceiver,
	PageRequest,
	RotationSource,
} from "../../src/escalation/index.js";
import type { CdContext } from "../../src/ports.js";
import { type Clock, TENANT } from "../journal.js";

export const MINUTE = 60_000;
export const POLICY = Object.freeze({
	rotationId: "primary",
	ackTimeoutMs: 5 * MINUTE,
	maxRounds: 2,
});
export const INCIDENT = Object.freeze({
	incidentId: "incident-1",
	title: "Checkout is failing",
});

export function contextOf(clock: Clock, tenant = TENANT): CdContext {
	return {
		tenant,
		principal: { kind: "service", id: "cd" },
		now: clock.now,
	};
}

export function fakeRotation(
	...responders: string[]
): RotationSource & { responders: OnCallResponder[]; asked: number[] } {
	const rotation = {
		responders: responders.map((responderId, index) => ({
			responderId,
			level: index + 1,
		})),
		asked: [] as number[],
		async onCall({ atMs }: Readonly<{ atMs: number }>) {
			rotation.asked.push(atMs);
			return rotation.responders;
		},
	};
	return rotation;
}

export type FakeReceiver = PageReceiver & {
	readonly requests: PageRequest[];
	readonly delivered: Map<string, PageRequest>;
	outcome: (request: PageRequest) => PageOutcome;
	down: boolean;
	blind: boolean;
	decision: HumanDecision | undefined;
};

export function fakeReceiver(clock: Clock): FakeReceiver {
	const receipts: {
		receiptId: string;
		responderId: string;
		deliveredAtMs: number;
	}[] = [];
	const receiver: FakeReceiver = {
		requests: [],
		delivered: new Map(),
		outcome: () => ({ status: "accepted", pageRef: "page-1" }),
		down: false,
		blind: false,
		decision: undefined,
		async page(request) {
			receiver.requests.push(request);
			if (receiver.down) throw new Error("receiver unavailable");
			const outcome = receiver.outcome(request);
			if (
				outcome.status === "accepted" &&
				!receiver.delivered.has(request.idempotencyKey)
			) {
				receiver.delivered.set(request.idempotencyKey, request);
				receipts.push({
					receiptId: `receipt-${receipts.length + 1}`,
					responderId: request.responderId,
					deliveredAtMs: clock.now(),
				});
			}
			return outcome;
		},
		async observe() {
			if (receiver.blind) throw new Error("receiver unreadable");
			return {
				deliveries: [...receipts],
				...(receiver.decision ? { decision: receiver.decision } : undefined),
			};
		},
	};
	return receiver;
}

export function acknowledgedBy(
	responderId: string,
	answeredAtMs: number,
): HumanDecision {
	return {
		evidenceId: `ack-${responderId}`,
		responderId,
		decision: "acknowledged",
		answeredAtMs,
	};
}
