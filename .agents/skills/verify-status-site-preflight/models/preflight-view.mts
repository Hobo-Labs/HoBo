type State = {
	readonly phase: 'checking' | 'rejected' | 'writing' | 'done';
};
type Action = 'Check' | 'Prepare' | 'EarlyRoot' | 'Write' | 'Wait';
export const title = 'Write a status site';
export const state = (v: State) => ({ checking: 'Validate all page slugs', rejected: 'Batch rejected without writes', writing: 'Write validated pages', done: 'Site written' })[v.phase];
export const step = (action: Action) => ({ Check: 'validate next slug', Prepare: 'finish validation', EarlyRoot: 'create site root', Write: 'write page', Wait: 'wait' })[action] ?? action;
