import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { SandboxTier } from "../../src/_generated/fleet_pb.js";
import { BUS_ASSERTIONS } from "../../src/testing/conformance/bus.js";
import {
	runBusConformance,
	runJournalConformance,
	runKeyStoreConformance,
	runReplicaConformance,
	runSandboxConformance,
	runSandboxIsolationProbe,
	runTransportConformance,
} from "../../src/testing/conformance/index.js";
import { ISOLATION_ASSERTIONS } from "../../src/testing/conformance/isolation.js";
import { JOURNAL_ASSERTIONS } from "../../src/testing/conformance/journal.js";
import { KEYSTORE_ASSERTIONS } from "../../src/testing/conformance/keystore.js";
import { REPLICA_ASSERTIONS } from "../../src/testing/conformance/replica.js";
import { SANDBOX_ASSERTIONS } from "../../src/testing/conformance/sandbox.js";
import { TRANSPORT_ASSERTIONS } from "../../src/testing/conformance/transport.js";
import {
	createFakeSandboxDriver,
	createMemoryBus,
	createMemoryEventStore,
} from "../../src/testing/plumbing/index.js";
import {
	BROKEN_BUSES,
	FROM_NOW_ASSERTIONS,
	subscribedAfter,
} from "./doubles/bus.js";
import {
	BROKEN_ISOLATION,
	commandOutlivesAbort,
	isolatedSubject,
	LEFT_BEHIND,
	unseenProcesses,
} from "./doubles/isolation.js";
import { BROKEN_JOURNALS } from "./doubles/journal.js";
import { BROKEN_KEYSTORES, memoryKeyStore } from "./doubles/keystore.js";
import { BROKEN_REPLICAS, memoryReplica } from "./doubles/replica.js";
import { BROKEN_SANDBOXES } from "./doubles/sandbox.js";
import {
	BROKEN_TRANSPORTS,
	memoryTransports,
	unpluggedTransports,
} from "./doubles/transport.js";
import {
	eachAssertionCatchesItsBreak,
	failingAssertions,
	failures,
} from "./harness.js";

describe("runBusConformance", () => {
	beforeEach(() => {
		vi.useFakeTimers().setTimerTickMode("nextTimerAsync");
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	describe("the in-memory bus passes", () => {
		runBusConformance(async () => createMemoryBus(Date.now));
	});
	describe("broken buses fail", () => {
		eachAssertionCatchesItsBreak(BUS_ASSERTIONS, BROKEN_BUSES);
	});
	it("a subscription that goes live late passes, and one that never does fails", async () => {
		expect(FROM_NOW_ASSERTIONS).toHaveLength(2);
		const failing = async (ms: number) =>
			(
				await Promise.all(
					FROM_NOW_ASSERTIONS.map((assertion) =>
						failingAssertions([assertion], subscribedAfter(ms)),
					),
				)
			).flat();
		const [late, never] = await Promise.all([failing(300), failing(60_000)]);
		expect(late).toEqual([]);
		expect(never).toEqual(FROM_NOW_ASSERTIONS.map(({ name }) => name));
	}, 30_000);
});

describe("runTransportConformance", () => {
	describe("an in-memory transport pair passes", () => {
		runTransportConformance(memoryTransports);
	});
	describe("broken transports fail", () => {
		eachAssertionCatchesItsBreak(
			TRANSPORT_ASSERTIONS,
			BROKEN_TRANSPORTS,
			120_000,
		);
	});
	it("a failed dial fails each assertion that needs it with the dial's reason", async () => {
		const reasons = [
			...(await failures(TRANSPORT_ASSERTIONS, unpluggedTransports)).values(),
		];
		expect(reasons).toHaveLength(4);
		for (const reason of reasons)
			expect(reason).toContain("session-denied: the cable is unplugged");
	});
});

describe("runSandboxConformance", () => {
	describe("the fake sandbox driver passes", () => {
		runSandboxConformance(() =>
			createFakeSandboxDriver(SandboxTier.S1_CONTAINER),
		);
	});
	describe("broken sandbox drivers fail", () => {
		eachAssertionCatchesItsBreak(SANDBOX_ASSERTIONS, BROKEN_SANDBOXES);
	});
});

describe.concurrent("runSandboxIsolationProbe", () => {
	afterAll(() => {
		for (const child of LEFT_BEHIND) child.kill("SIGKILL");
	});
	describe("a simulated, well-isolated driver passes", () => {
		runSandboxIsolationProbe(isolatedSubject.make, isolatedSubject.options);
	});
	describe("simulated drivers broken in one way fail", () => {
		eachAssertionCatchesItsBreak(
			ISOLATION_ASSERTIONS,
			BROKEN_ISOLATION,
			120_000,
		);
	});
	it("fails a driver that ends an aborted exec but not its command", async () => {
		expect(
			await failingAssertions(ISOLATION_ASSERTIONS, commandOutlivesAbort),
		).toEqual(["an aborted exec ends, and its command with it"]);
	}, 120_000);
	it("fails a driver whose processes it cannot see, rather than passing it", async () => {
		expect(
			await failingAssertions(ISOLATION_ASSERTIONS, unseenProcesses),
		).toEqual([
			"an aborted exec ends, and its command with it",
			"an exec ends with its command, though a background process holds its output",
			"no container or VM is left after destroy",
		]);
	}, 120_000);
	it("fails the fake sandbox driver", async () => {
		const failing = await failingAssertions(ISOLATION_ASSERTIONS, {
			...isolatedSubject,
			make: async () => createFakeSandboxDriver(SandboxTier.S1_CONTAINER),
		});
		expect(failing).toContain(
			"the sandbox runs with no effective capabilities",
		);
		expect(failing.length).toBeGreaterThanOrEqual(
			ISOLATION_ASSERTIONS.length - 1,
		);
	}, 120_000);
});

describe("runKeyStoreConformance", () => {
	describe("an in-memory key store passes", () => {
		runKeyStoreConformance(memoryKeyStore);
	});
	describe("broken key stores fail", () => {
		eachAssertionCatchesItsBreak(KEYSTORE_ASSERTIONS, BROKEN_KEYSTORES);
	});
});

describe("runReplicaConformance", () => {
	describe("an in-memory replica keeping the register's rules passes", () => {
		runReplicaConformance(memoryReplica);
	});
	describe("broken replicas fail", () => {
		eachAssertionCatchesItsBreak(REPLICA_ASSERTIONS, BROKEN_REPLICAS);
	});
});

describe("runJournalConformance", () => {
	describe("the in-memory event store passes", () => {
		runJournalConformance(async () => createMemoryEventStore());
	});
	describe("broken event stores fail", () => {
		eachAssertionCatchesItsBreak(JOURNAL_ASSERTIONS, BROKEN_JOURNALS);
	});
});
