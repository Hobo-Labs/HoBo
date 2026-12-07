type State = {
  readonly phase: 'parse' | 'refused' | 'reserve' | 'provision' | 'done';
};
type Action = 'Parse' | 'Reserve' | 'Provision' | 'Done';
export const title = 'Reject invalid residency before Yard generation';
export const state = (v: State) => ({
  parse: 'Residency request received',
  refused: 'Invalid residency refused',
  reserve: 'Residency accepted for generation',
  provision: 'Generation funding held',
  done: 'Yard generation invoked',
})[v.phase];
export const step = (action: Action, from: State, to: State) => ({
  Parse: to.phase === 'refused' ? 'refuse an invalid tag' : 'accept a valid tag',
  Reserve: 'reserve generation funding',
  Provision: 'invoke the Yard provider',
  Done: 'finish',
})[action] ?? null;
