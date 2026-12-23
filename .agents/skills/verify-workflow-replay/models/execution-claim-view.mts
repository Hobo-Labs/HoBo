type Host = 'first' | 'second';
type Phase = 'idle' | 'read' | 'claimed' | 'running' | 'applied' | 'returned' | 'refused';
type State = {
  readonly step: 'unscheduled' | 'repeatable' | 'scheduled' | 'completed';
  readonly phase: Readonly<Record<Host, Phase>>;
  readonly applied: number;
};
type Action = 'Read' | 'Claim' | 'SkipClaim' | 'Schedule' | 'Apply' | 'Record' | 'LoseFence' | 'Crash' | 'Done';
export const title = 'Fence workflow executions across hosts';
export const state = (v: State) => {
  if (v.applied > 1) return 'Effect repeated';
  if (v.step === 'completed') return 'Effect recorded';
  if (v.step !== 'scheduled') return 'Effect may start';
  const phases = Object.values(v.phase);
  if (phases.includes('running') || phases.includes('applied')) return 'One host runs the effect';
  return 'Effect outcome in doubt';
};
export const step = (action: Action) => ({ Read: 'read journal', Claim: 'append claim', SkipClaim: 'skip claim', Schedule: 'schedule effect', Apply: 'apply effect', Record: 'record completion', LoseFence: 'refuse stale host', Crash: 'host stops', Done: 'wait' })[action];
