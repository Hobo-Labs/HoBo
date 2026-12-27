const RealDate = Date;
const base = Number(process.env.TEST_CLOCK_BASE_MS);
const speed = Number(process.env.TEST_CLOCK_SPEED);
const now = () => Math.floor(base + (RealDate.now() - base) * speed);

globalThis.Date = class extends RealDate {
	constructor(...args) {
		if (args.length === 0) super(now());
		else super(...args);
	}
	static now() {
		return now();
	}
};
