type Page<T> = { children: Page<T>[]; values: T[] };
export class Tape<T> {
	private readonly root: Page<T> = { children: [], values: [] };
	length = 0n;
	private locate(index: bigint) {
		let page = this.root;
		while (index >= 256n) {
			const d = Number(index % 256n);
			page = page.children[d] ??= { children: [], values: [] };
			index = index / 256n;
		}
		return { page, d: Number(index) };
	}
	push(value: T) {
		const index = this.length;
		const { page, d } = this.locate(index);
		page.values[d] = value;
		this.length++;
		return index;
	}
	get(index: bigint) {
		if (index < 0n || index >= this.length) return undefined;
		const { page, d } = this.locate(index);
		return page.values[d];
	}
	*[Symbol.iterator]() {
		for (let i = 0n; i < this.length; i++) {
			const value = this.get(i);
			if (value === undefined) throw new RangeError("missing tape entry");
			yield value;
		}
	}
}
