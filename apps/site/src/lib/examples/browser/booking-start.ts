export async function firstBookingCount(
	read: () => Promise<number>,
	stopped: () => boolean,
) {
	const deadline = performance.now() + 15000;
	let delay = 25;
	while (!stopped() && performance.now() < deadline) {
		try {
			return await read();
		} catch {
			await new Promise((r) => setTimeout(r, delay));
			delay = Math.min(300, delay * 2);
		}
	}
	throw new Error("The local booking service did not start.");
}
