const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;

export function stopSignal(): Promise<void> {
	return new Promise((resolve) => {
		const stop = () => {
			for (const signal of STOP_SIGNALS) process.off(signal, stop);
			resolve();
		};
		for (const signal of STOP_SIGNALS) process.on(signal, stop);
	});
}
