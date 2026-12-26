export async function* answering<T>(
	source: AsyncIterable<T>,
	silenceMs: number,
): AsyncGenerator<T> {
	const iterator = source[Symbol.asyncIterator]();
	let open = true;
	try {
		while (true) {
			let timer: NodeJS.Timeout | undefined;
			const silence = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("a store stopped answering")),
					silenceMs,
				);
			});
			const step = await Promise.race([iterator.next(), silence]).finally(() =>
				clearTimeout(timer),
			);
			if (step.done) {
				open = false;
				return;
			}
			yield step.value;
		}
	} finally {
		if (open) void iterator.return?.().catch(() => {});
	}
}
