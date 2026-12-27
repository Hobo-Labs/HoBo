export const FAULT_SECRET = "Bearer synthetic-credential-0123456789";
export const FAULTS = ["throw", "abort"] as const;
export type Fault = (typeof FAULTS)[number];

export function faultAt(at: number, fault: Fault) {
	const stop = new AbortController();
	let calls = 0;
	let struck: string | undefined;
	function hit(member: string) {
		if (calls++ !== at) return;
		struck = member;
		if (fault === "abort") stop.abort();
		else throw new Error(`upstream refused ${FAULT_SECRET}`);
	}
	return {
		signal: stop.signal,
		struck: () => struck,
		guard<Args extends unknown[], Result>(
			member: string,
			call: (...args: Args) => Result,
		) {
			return (...args: Args): Result => {
				hit(member);
				return call(...args);
			};
		},
	};
}

export async function everyFault(
	run: (
		plan: ReturnType<typeof faultAt>,
		fault: Fault,
		at: number,
	) => Promise<void>,
	faults: readonly Fault[] = FAULTS,
): Promise<number> {
	let scenarios = 0;
	for (const fault of faults)
		for (let at = 0; ; at++) {
			const plan = faultAt(at, fault);
			await run(plan, fault, at);
			if (plan.struck() === undefined) break;
			scenarios++;
		}
	return scenarios;
}
