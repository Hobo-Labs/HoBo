export const title = 'Refuse duplicate payer inventory';
export const state = (v) => ({
  unrouted: 'Job awaits routing',
  admitted: 'Duplicate inventory admitted',
  refused: 'Duplicate inventory refused',
})[v.phase];
export const step = () => 'two offers name one payer';
