export interface LoadClock {
	now(): number;
	after(ms: number, run: () => void): void;
	wait(ms: number): Promise<void>;
	advance(): Promise<void>;
	turn(): Promise<void>;
	wake(): void;
	dispose(): void;
}

const EPOCH_MS = 1_800_000_000_000;

interface Timer {
	at: number;
	order: number;
	run(): void;
}

function precedes(a: Timer, b: Timer) {
	return a.at === b.at ? a.order < b.order : a.at < b.at;
}

function timerHeap() {
	const items: Timer[] = [];
	function swap(a: number, b: number) {
		const [left, right] = [items[a], items[b]];
		if (!left || !right) throw new Error("timer heap out of range");
		items[a] = right;
		items[b] = left;
	}
	function before(a: number, b: number) {
		const [left, right] = [items[a], items[b]];
		return left !== undefined && right !== undefined && precedes(left, right);
	}
	return {
		push(timer: Timer) {
			let index = items.push(timer) - 1;
			while (index > 0) {
				const parent = (index - 1) >> 1;
				if (!before(index, parent)) return;
				swap(index, parent);
				index = parent;
			}
		},
		pop() {
			if (items.length === 0) return undefined;
			swap(0, items.length - 1);
			const first = items.pop();
			let index = 0;
			for (;;) {
				const left = 2 * index + 1;
				const child = before(left + 1, left) ? left + 1 : left;
				if (!before(child, index)) return first;
				swap(child, index);
				index = child;
			}
		},
	};
}

export function createVirtualClock(): LoadClock {
	const timers = timerHeap();
	const originalTimeout = AbortSignal.timeout;
	let now = EPOCH_MS;
	let order = 0;
	function after(ms: number, run: () => void) {
		timers.push({ at: now + ms, order: order++, run });
	}
	AbortSignal.timeout = (ms) => {
		const controller = new AbortController();
		after(ms, () => controller.abort());
		return controller.signal;
	};
	return {
		now: () => now,
		after,
		async wait(ms) {
			now += ms;
		},
		async advance() {
			const timer = timers.pop();
			if (!timer) throw new Error("the load run stopped making progress");
			now = Math.max(now, timer.at);
			timer.run();
			await new Promise((resolve) => setImmediate(resolve));
		},
		async turn() {},
		wake() {},
		dispose() {
			AbortSignal.timeout = originalTimeout;
		},
	};
}

export function createWallClock(): LoadClock {
	const started = performance.now();
	const timers = new Set<NodeJS.Timeout>();
	let signalled = false;
	let resume: (() => void) | undefined;
	function wake() {
		signalled = true;
		resume?.();
	}
	return {
		now: () => EPOCH_MS + Math.floor(performance.now() - started),
		after(ms, run) {
			const timer = setTimeout(
				() => {
					timers.delete(timer);
					run();
				},
				Math.max(0, ms),
			);
			timers.add(timer);
		},
		wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		async advance() {
			if (!signalled)
				await new Promise<void>((resolve) => {
					resume = resolve;
				});
			else await new Promise((resolve) => setImmediate(resolve));
			signalled = false;
			resume = undefined;
		},
		turn: () => new Promise((resolve) => setImmediate(resolve)),
		wake,
		dispose() {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		},
	};
}
