export async function untilStopped(
	finish: () => void | Promise<void>,
): Promise<void> {
	const signals = ["SIGINT", "SIGTERM"] as const;
	let stop = () => {};
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	for (const signal of signals) process.once(signal, stop);
	try {
		await stopped;
		await finish();
	} finally {
		for (const signal of signals) process.off(signal, stop);
	}
}
