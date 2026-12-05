export type Price = {
	amount: number;
};

export function total(prices: readonly Price[]): number {
	return prices.reduce((sum, price) => sum + price.amount, 0);
}
