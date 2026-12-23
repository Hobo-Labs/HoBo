type State = {
  readonly doubt: string;
  readonly holder: string;
  readonly live: boolean;
};
type Action = 'Acquire' | 'Lapse' | 'Begin' | 'Finish' | 'Settle' | 'Interrupt' | 'Refuse' | 'Crash' | 'Lose' | 'Wait';
export const title = 'Claim a Camp before changing it';
export const state = (v: State) => {
  if (v.holder !== 'none') return v.live ? 'One operation holds the Camp' : 'Claim lapsed and needs its operation, a successor or a reviewed rollback';
  if (v.doubt !== 'none') return 'Camp in doubt after an interrupted operation';
  return 'Camp free';
};
export const step = (action: Action) => ({ Acquire: 'claim the Camp', Lapse: 'lease runs out', Begin: 'fence and start an effect', Finish: 'effect returns', Settle: 'record and release', Interrupt: 'release with the result unrecorded', Refuse: 'release unchanged', Crash: 'worker stops', Lose: 'stale worker is fenced', Wait: 'wait' })[action] ?? action;
