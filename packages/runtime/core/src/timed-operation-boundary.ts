export function createTimedOperationBoundary(
	maxInFlight: number,
	timeoutMs: number,
) {
	const schedule = setTimeout;
	const cancel = clearTimeout;
	const now = performance.now.bind(performance);
	let active = 0;
	return Object.freeze({
		occupied: () => active > 0,
		run<T>(capacity: T, uncertain: T, dispatch: () => Promise<T>): Promise<T> {
			if (active >= maxInFlight) return Promise.resolve(capacity);
			active++;
			const deadline = now() + timeoutMs;
			let expired = false;
			return new Promise<T>((resolve) => {
				let timer: ReturnType<typeof schedule>;
				try {
					timer = schedule(() => {
						expired = true;
						resolve(uncertain);
					}, timeoutMs);
				} catch {
					active--;
					resolve(uncertain);
					return;
				}
				const finish = () => {
					active--;
					try {
						cancel(timer);
					} catch {}
				};
				if (expired || now() >= deadline) {
					finish();
					resolve(uncertain);
					return;
				}
				const work = Promise.resolve().then(() =>
					expired || now() >= deadline ? uncertain : dispatch(),
				);
				void work.then(
					(value) => {
						finish();
						resolve(expired || now() >= deadline ? uncertain : value);
					},
					() => {
						finish();
						resolve(uncertain);
					},
				);
			});
		},
	});
}
