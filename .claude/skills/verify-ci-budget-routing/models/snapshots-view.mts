export const title = 'Route using provider-account spending';
export const state = (v) => ({
  unrouted: 'Read provider observations',
  admitted: 'Funded runner admitted',
  refused: 'Provider budget insufficient',
})[v.phase];
export const step = (action) => ({ Route: 'include observed spending', Done: 'wait' })[action] ?? action;
