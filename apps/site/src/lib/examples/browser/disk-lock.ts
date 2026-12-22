export async function holdDisk(name: string, waiting: () => void) {
	if (!navigator.locks) return;
	const hold = (options: LockOptions) =>
		new Promise<boolean>((resolve, reject) => {
			navigator.locks
				.request(name, options, (lock) => {
					resolve(lock !== null);
					return lock ? new Promise<void>(() => {}) : undefined;
				})
				.catch(reject);
		});
	if (await hold({ ifAvailable: true })) return;
	waiting();
	await hold({});
}
