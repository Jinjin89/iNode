import { beforeEach, expect, it, vi } from 'vitest';
import { content, diagnosticAction, emptyReport, handle } from './model';

const harness = vi.hoisted(() => ({
  slots: [],
  slot: 0,
  effects: [],
  canvasProps: null,
  whenProps: null,
  secretsProps: null,
  calls: [],
  replies: [],
  replyHandlers: [],
  shortcuts: null,
  callImpl: () => (async function* () {})(),
  rendered: null,
}));

vi.mock('react', () => ({
  useState: initial => {
    const slots = harness.slots;
    const idx = harness.slot++;
    if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial;
    return [slots[idx], next => {
      slots[idx] = typeof next === 'function' ? next(slots[idx]) : next;
    }];
  },
  useReducer: (reducer, initial) => {
    const idx = harness.slot++;
    if (!(idx in harness.slots)) harness.slots[idx] = initial;
    return [harness.slots[idx], action => { harness.slots[idx] = reducer(harness.slots[idx], action); }];
  },
  useRef: initial => {
    const idx = harness.slot++;
    if (!(idx in harness.slots)) harness.slots[idx] = { current: initial };
    return harness.slots[idx];
  },
  useCallback: (fn, deps) => {
    const idx = harness.slot++;
    const prev = harness.slots[idx];
    const changed = !prev || !deps || deps.some((dep, i) => !Object.is(dep, prev.deps?.[i]));
    if (changed) harness.slots[idx] = { fn, deps };
    return harness.slots[idx].fn;
  },
  useEffect: (fn, deps) => {
    const idx = harness.slot++;
    const prev = harness.slots[idx];
    const changed = !prev || !deps || deps.some((dep, i) => !Object.is(dep, prev.deps?.[i]));
    harness.slots[idx] = { deps };
    if (changed) harness.effects.push(fn);
  },
  useLayoutEffect: () => {},
  useMemo: fn => fn(),
  useId: () => 'test-id',
  useSyncExternalStore: () => null,
}));
vi.mock('./Canvas', () => ({
  Canvas: props => { harness.canvasProps = props; return null; },
  Field: () => null,
  Messages: () => null,
  useCheckDelay: () => [false, vi.fn()],
  hasUnwiredOutputs: vi.fn(() => false),
  useProposal: (workflow, edit, _s, rev) => {
    harness.proposalRevision = rev;
    harness.cancelProposal = vi.fn();
    return [null, build => edit(build(workflow).workflow), null, harness.cancelProposal];
  },
}));
vi.mock('./ui', async original => ({
  ...await original(),
  owner: () => null,
  ownsPage: () => true,
  press: fn => fn(),
  useReply: (operation, args, receive, fail) => {
    if (operation) {
      harness.replies.push([operation, ...args]);
      harness.replyHandlers.push([operation, receive, fail]);
    }
  },
  useShortcuts: handlers => { harness.shortcuts = handlers; },
}));
vi.mock('./client', () => ({
  op: { 'workflow remove': 'workflow remove', 'trigger save': 'trigger save', 'plugins inspect': 'plugins inspect', search: 'search', add: 'add', plugins: 'plugins', help: 'help', nodes: 'nodes', runs: 'runs', show: 'show', save: 'save', check: 'check', run: 'run', 'run part': 'run part', 'runs follow': 'runs follow', 'runs show': 'runs show', 'runs from': 'runs from', 'runs again': 'runs again', 'runs stop': 'runs stop', watch: 'watch', 'secret list': 'secret list', 'trigger list': 'trigger list', 'trigger add': 'trigger add', 'trigger on': 'trigger on', 'trigger off': 'trigger off', 'trigger clear': 'trigger clear', 'trigger remove': 'trigger remove' },
  call: (operation, ...args) => {
    harness.calls.push([operation, ...args]);
    return harness.callImpl(operation, ...args);
  },
}));
vi.mock('./When', async original => ({ ...await original(), When: props => { harness.whenProps = props; return null; } }));
vi.mock('./Secrets', () => ({ NewSecretDialog: () => null, Secrets: props => { harness.secretsProps = props; return null; } }));
vi.mock('./Runs', () => ({ Runs: () => null }));
vi.mock('./Value', () => ({ Duration: () => null, Value: () => null }));
vi.mock('./Plugins', async original => {
  const plugins = await original();
  return { ...plugins, inspectSourceWith: vi.fn(plugins.inspectSourceWith) };
});
vi.mock('./Icon', () => ({ Icon: () => null }));

import { Plugins, PluginInspection, inspectSourceWith } from './Plugins';
import { App } from './App';
import { Canvas, hasUnwiredOutputs } from './Canvas';
import { Guide } from './Guide';
import { Icon } from './Icon';
import { DiagnosticAction } from './ui';
import { When } from './When';
import { Runs } from './Runs';
import { Secrets } from './Secrets';

function findProps(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findProps(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node.props;
  return findProps(node.props?.children, predicate);
}

const runIn = (slots, fn) => {
  const prev = [harness.slots, harness.slot, harness.effects];
  harness.slots = slots; harness.slot = 0; harness.effects = [];
  const out = fn();
  const effs = harness.effects;
  [harness.slots, harness.slot, harness.effects] = prev;
  for (const eff of effs) eff();
  return out;
};

function renderApp() {
  harness.slot = 0;
  harness.effects = [];
  harness.rendered = App();
  harness.canvasProps = findProps(harness.rendered, el => el.type === Canvas);
  if (harness.submit) {
    const submit = findProps(harness.rendered, el => el.type === 'button' && el.props.type === 'submit');
    if (submit?.ref) submit.ref.current = harness.submit;
  }
  if (harness.backButton) {
    const back = findProps(harness.rendered, el => el.props?.children === 'Back to editing');
    if (back?.ref) back.ref.current = harness.backButton;
  }
  for (const effect of harness.effects) effect();
}

async function flush(cycles = 5) {
  for (let i = 0; i < cycles; i++) {
    await Promise.resolve();
    renderApp();
  }
}

beforeEach(() => {
  harness.slots = [];
  harness.slot = 0;
  harness.effects = [];
  harness.canvasProps = null;
  harness.calls = [];
  harness.replies = [];
  harness.replyHandlers = [];
  harness.shortcuts = null;
  harness.submit = null;
  harness.backButton = null;
  harness.callImpl = () => (async function* () {})();
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], activeElement: null };
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
});

function hasRunInputsForm(node) {
  return !!findProps(node, el => el.props?.id === 'run-inputs');
}

function hasErrorNotice(node) {
  return !!findProps(node, el => typeof el.props?.className === 'string' && el.props.className.includes('notice problem'));
}

it('ignores a delayed full-run op.runs response after Run to here starts (G1)', async () => {
  const wf = {
    inputs: { x: 'text' },
    steps: {
      stepA: { use: 'text.upper', in: { text: '=inputs.x' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'text', from: ['inputs', 'x'], path: ['steps', 'stepA', 'in', 'text'] }],
  };
  let resolveFullRuns;
  let firstRuns = true;
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') {
      if (firstRuns) { firstRuns = false; yield []; return; }
      yield await new Promise(resolve => { resolveFullRuns = resolve; });
    } else if (operation === 'run part') {
      yield 'run-b-' + args[1];
    }
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();

  const fullRunBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.className === 'primary' && el.props?.onClick);
  expect(fullRunBtn).toBeTruthy();
  fullRunBtn.onClick();
  await flush(2);
  expect(typeof resolveFullRuns).toBe('function');

  harness.canvasProps.onRunPart('stepB');
  await flush(4);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');

  resolveFullRuns([{ node: 'w', id: 'ignored' }]);
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');
  expect(harness.calls).not.toContainEqual(['runs show', 'ignored']);
});

it('follows Run to here after a post-dispatch edit while the superseded full-run lookup is delayed', async () => {
  const workflow = { inputs: { msg: 'text' }, steps: { task: { use: 'upper', in: { text: 'before' } } } };
  const history = Promise.withResolvers(), started = Promise.withResolvers();
  let delayHistory = false;
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield delayHistory ? history.promise : [];
    if (op === 'run part') yield started.promise;
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('saved');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  delayHistory = true;
  toolbarRun().onClick();
  await flush();
  expect(toolbarRun().children).toContain('Loading inputs…');

  harness.canvasProps.onRunPart('task');
  await flush();
  expect(harness.calls).toContainEqual(['run part', 'saved', 'task', {}, 'saved', '1']);
  harness.canvasProps.onDraftChange('text', { rootStep: 'task', path: ['steps', 'task', 'in', 'text'], text: 'after', detached: false });
  renderApp();
  started.resolve('partial-id');
  await flush(8);
  expect(harness.canvasProps.stepRun?.id).toBe('partial-id');
  expect(harness.replies).toContainEqual(['runs follow', 'partial-id']);
  expect(toolbarRun().disabled).toBe(true);
  followRecord({ id: 'partial-id', state: 'done', finished: 'now' });
  expect(toolbarRun().disabled).toBe(false);

  history.resolve([{ node: 'saved', id: 'ignored' }]);
  await flush();
  expect(runForm()).toBeNull();
  expect(harness.canvasProps.stepRun?.id).toBe('partial-id');
  expect(harness.canvasProps.drafts.text.text).toBe('after');
  expect(harness.calls.filter(([op]) => op === 'run part' || op === 'run')).toHaveLength(1);
});

it('suppresses rejection errors from an obsolete partial op.runs lookup (G2)', async () => {
  const wf = {
    inputs: { x: 'text' },
    steps: {
      stepA: { use: 'text.upper', in: { text: '=inputs.x' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'text', from: ['inputs', 'x'], path: ['steps', 'stepA', 'in', 'text'] }],
  };
  let rejectRunsA;
  let firstRuns = true;
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') {
      if (firstRuns) { firstRuns = false; yield []; return; }
      yield await new Promise((_resolve, reject) => { rejectRunsA = reject; });
    } else if (operation === 'run part') {
      yield 'run-b-' + args[1];
    }
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();

  harness.canvasProps.onRunPart('stepA');
  await flush(2);
  expect(typeof rejectRunsA).toBe('function');

  harness.canvasProps.onRunPart('stepB');
  await flush(4);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');

  rejectRunsA(new Error('stale runs failure'));
  await flush(4);
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');
});

it('ignores #run-inputs :invalid when switching Run to here to step B, while validating on submit (H2)', async () => {
  const wf = {
    inputs: { x: 'text' },
    steps: {
      stepA: { use: 'text.upper', in: { text: '=inputs.x' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'text', from: ['inputs', 'x'], path: ['steps', 'stepA', 'in', 'text'] }],
  };
  const reportValidity = vi.fn(() => false);
  const queried = [];
  globalThis.document = {
    querySelector: selector => {
      queried.push(selector);
      return selector.includes('#run-inputs') ? { reportValidity } : null;
    },
    querySelectorAll: () => [],
    activeElement: null,
  };
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'run-b-' + args[1];
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();

  harness.canvasProps.onRunPart('stepA');
  await flush();
  expect(hasRunInputsForm(harness.rendered)).toBe(true);

  const form = findProps(harness.rendered, el => el.props?.id === 'run-inputs');
  expect(form).toBeTruthy();
  form.onSubmit({ preventDefault: () => {} });
  expect(reportValidity).toHaveBeenCalledTimes(1);

  queried.length = 0;
  harness.canvasProps.onRunPart('stepB');
  await flush(4);
  expect(queried.some(selector => selector.includes('#run-inputs'))).toBe(false);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.calls).toContainEqual(['run part', 'w', 'stepB', {}, 'w', 'v1']);
});

it('blocks Run to here when #run-inputs has an invalid field consumed by the target, while allowing unrelated steps (#1)', async () => {
  const wf = {
    inputs: { headers: 'object' },
    steps: {
      stepA: { use: 'http.get', in: { headers: '=inputs.headers' } },
      stepC: { use: 'http.get', in: { headers: '=inputs.headers' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [
      { step: '(inline)/stepA', input: 'headers', from: ['inputs', 'headers'], path: ['steps', 'stepA', 'in', 'headers'] },
      { step: '(inline)/stepC', input: 'headers', from: ['inputs', 'headers'], path: ['steps', 'stepC', 'in', 'headers'] },
    ],
  };
  const reportValidity = vi.fn(() => false);
  let headersInvalid = false;
  const invalidHeadersField = {
    getAttribute: attr => attr === 'data-input' ? 'headers' : null,
    querySelector: selector => selector === ':invalid' ? { reportValidity } : null,
  };
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: selector => selector === '#run-inputs [data-input]' && headersInvalid ? [invalidHeadersField] : [],
    activeElement: null,
  };
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'run-' + args[1];
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();

  harness.canvasProps.onRunPart('stepA');
  await flush();
  expect(hasRunInputsForm(harness.rendered)).toBe(true);

  const headersField = findProps(harness.rendered, el => el.props?.label === 'headers');
  expect(headersField).toBeTruthy();
  headersField.onChange({ ok: true });
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.['data-input'] === 'headers')).toBeTruthy();
  headersInvalid = true;

  harness.calls = [];
  harness.canvasProps.onRunPart('stepA');
  await flush(3);
  expect(reportValidity).toHaveBeenCalledTimes(1);
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);

  harness.canvasProps.onRunPart('stepC');
  await flush(3);
  expect(reportValidity).toHaveBeenCalledTimes(2);
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);

  harness.canvasProps.onRunPart('stepB');
  await flush(4);
  expect(reportValidity).toHaveBeenCalledTimes(2);
  expect(harness.calls).toContainEqual(['run part', 'w', 'stepB', {}, 'w', 'v1']);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
});

it('protects an in-flight acknowledgement from opening or dismissing the previous result', async () => {
  const wf = { inputs: {}, steps: { stepA: { use: 'noop' } }, outputs: {} };
  let resolveRun;
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'part-1';
    else if (operation === 'run') yield await new Promise(resolve => { resolveRun = resolve; });
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report: emptyReport });
  renderApp();

  harness.canvasProps.onRunPart('stepA');
  await flush(6);
  expect(harness.canvasProps.stepRun?.id).toBe('part-1');
  followRecord({ id: 'part-1', state: 'done', finished: 'now' });
  const openPrevious = harness.canvasProps.onOpenRun;

  const fullRunBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.className === 'primary' && el.props?.onClick);
  expect(fullRunBtn.disabled).toBe(false);
  fullRunBtn.onClick();
  await flush(3);
  expect(typeof resolveRun).toBe('function');

  expect(button('Open full run').disabled).toBe(true);
  expect(harness.canvasProps.openRunDisabled).toBe(true);
  button('Open full run').onClick();
  openPrevious('part-1', ['task', 'child']);
  renderApp();
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  harness.canvasProps.onDismissStepRun();
  renderApp();
  expect(harness.canvasProps.stepRun).toBeNull();

  resolveRun('full-1');
  await flush(4);
  expect(harness.replies).toContainEqual(['runs follow', 'full-1']);
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'full-1', step: '' });
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
});

it('passes basedOn atomically to op["run part"] without a separate op.show call', async () => {
  const wf = { inputs: {}, steps: { stepA: { use: 'noop' } }, outputs: {} };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'run-1';
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report: emptyReport });
  renderApp();
  harness.calls = [];
  harness.canvasProps.onRunPart('stepA');
  await flush(4);
  expect(harness.calls.some(([operation]) => operation === 'show')).toBe(false);
  expect(harness.calls).toContainEqual(['run part', 'w', 'stepA', {}, 'w', 'v1']);
  expect(harness.canvasProps.stepRun?.id).toBe('run-1');
});

it('ignores a late op.runs history response for step A after step B starts', async () => {
  const wf = {
    inputs: { x: 'text' },
    steps: {
      stepA: { use: 'text.upper', in: { text: '=inputs.x' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'text', from: ['inputs', 'x'], path: ['steps', 'stepA', 'in', 'text'] }],
  };
  let resolveRunsA;
  let firstRuns = true;
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') {
      if (firstRuns) { firstRuns = false; yield []; return; }
      yield await new Promise(resolve => { resolveRunsA = resolve; });
    } else if (operation === 'run part') {
      yield 'run-b-' + args[1];
    }
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();

  harness.canvasProps.onRunPart('stepA');
  await flush(2);
  expect(typeof resolveRunsA).toBe('function');

  harness.canvasProps.onRunPart('stepB');
  await flush(4);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');

  resolveRunsA([{ node: 'w', id: 'ignored' }]);
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');
});

it('validates #run-inputs against fresh check report before closing or dispatching (Finding A)', async () => {
  const wf = {
    inputs: { headers: 'object' },
    steps: {
      stepA: { use: 'http.get', in: { headers: '=inputs.headers' } },
      stepB: { use: 'noop' },
    },
    outputs: {},
  };
  const oldReport = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'headers', from: ['inputs', 'headers'], path: ['steps', 'stepA', 'in', 'headers'] }],
  };
  const editedWf = {
    ...wf,
    steps: {
      ...wf.steps,
      stepB: { use: 'http.get', in: { headers: '=inputs.headers' } },
    },
  };
  const newReport = {
    ...emptyReport,
    references: [
      ...oldReport.references,
      { step: '(inline)/stepB', input: 'headers', from: ['inputs', 'headers'], path: ['steps', 'stepB', 'in', 'headers'] },
    ],
  };
  const reportValidity = vi.fn(() => false);
  let headersInvalid = false;
  const invalidHeadersField = {
    getAttribute: attr => attr === 'data-input' ? 'headers' : null,
    querySelector: selector => selector === ':invalid' ? { reportValidity } : null,
  };
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: selector => selector === '#run-inputs [data-input]' && headersInvalid ? [invalidHeadersField] : [],
    activeElement: null,
  };
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'run-' + args[1];
  })();
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report: oldReport });
  renderApp();

  // Open full #run-inputs form, commit valid headers, then make its control :invalid.
  const fullRunBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.className === 'primary' && el.props?.onClick);
  fullRunBtn.onClick();
  await flush();
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  findProps(harness.rendered, el => el.props?.label === 'headers').onChange({ ok: true });
  renderApp();
  headersInvalid = true;

  // Edit stepB so it now depends on headers, while check still holds oldReport.
  harness.canvasProps.onEdit(() => editedWf);
  renderApp();
  harness.calls = [];

  // Delayed check order: click Run to here on stepB while check is still pending.
  harness.canvasProps.onRunPart('stepB');
  await flush(3);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);
  expect(reportValidity).toHaveBeenCalledTimes(0);

  // Deliver the fresh check report: validation rejects and keeps #run-inputs open.
  harness.canvasProps.onCheck({ document: content(editedWf), report: newReport });
  await flush(4);
  expect(reportValidity).toHaveBeenCalledTimes(1);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);

  // Check-before-click order: fresh check is already in place when clicking Run to here.
  harness.canvasProps.onRunPart('stepB');
  await flush(3);
  expect(reportValidity).toHaveBeenCalledTimes(2);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);
});

it('guards Cancel and Escape while op.run or op["run part"] is pending, keeping Cancel enabled during inputs lookup (Finding B)', async () => {
  const wf = {
    inputs: { x: 'text' },
    steps: { stepA: { use: 'text.upper', in: { text: '=inputs.x' } } },
    outputs: {},
  };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/stepA', input: 'text', from: ['inputs', 'x'], path: ['steps', 'stepA', 'in', 'text'] }],
  };
  let resolveRun;
  let resolvePart;
  let resolveRuns;
  let deferNextRuns = false;
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') {
      if (deferNextRuns) { deferNextRuns = false; yield await new Promise(resolve => { resolveRuns = resolve; }); return; }
      yield [];
    } else if (operation === 'run') {
      yield await new Promise(resolve => { resolveRun = resolve; });
    } else if (operation === 'run part') {
      yield await new Promise(resolve => { resolvePart = resolve; });
    }
  })();
  const cancelBtn = () => findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Cancel');

  // Pending inputs lookup with #run-inputs open: Cancel stays enabled and cancels stale lookup.
  renderApp();
  await flush(3);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), report });
  renderApp();
  harness.canvasProps.onRunPart('stepA');
  await flush(6);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  const fullRunBtn = () => findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary' && el.props?.onClick);
  expect(fullRunBtn().disabled).toBe(false);
  deferNextRuns = true;
  harness.calls = [];
  fullRunBtn().onClick();
  await flush(3);

  expect(typeof resolveRuns).toBe('function');
  expect(cancelBtn().disabled).toBe(false);
  cancelBtn().onClick();
  resolveRuns([{ node: 'w', id: 'ignored' }]);
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.calls).not.toContainEqual(['runs show', 'ignored']);

  // Partial run submission: Cancel disabled and Cancel/Escape ignored while op['run part'] is pending.
  harness.canvasProps.onRunPart('stepA');
  await flush();
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  expect(cancelBtn().disabled).toBe(false);
  findProps(harness.rendered, el => el.props?.label === 'x').onChange('hi');
  renderApp();
  findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault: () => {} });
  await flush(3);
  expect(typeof resolvePart).toBe('function');
  expect(cancelBtn().disabled).toBe(true);
  expect(fullRunBtn().disabled).toBe(true);
  expect(harness.canvasProps.runningPart).toBe(true);
  fullRunBtn().onClick();
  harness.shortcuts.run({});
  findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault() {} });
  await flush();
  expect(harness.calls.filter(([op]) => op === 'run' || op === 'run part')).toHaveLength(1);
  cancelBtn().onClick();
  harness.shortcuts.close({}, false);
  resolvePart('part-ack');
  await flush(6);
  expect(harness.canvasProps.stepRun?.id).toBe('part-ack');
  followRecord({ id: 'part-ack', state: 'done', finished: 'now' });

  // Full run submission: Cancel disabled and Cancel/Escape ignored while op.run is pending.
  expect(fullRunBtn().disabled).toBe(false);
  toolbarInputs().onClick();
  await flush(6);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault: () => {} });
  await flush(3);
  expect(typeof resolveRun).toBe('function');
  expect(cancelBtn().disabled).toBe(true);
  expect(harness.canvasProps.runningPart).toBe(true);
  harness.canvasProps.onRunPart('stepA');
  harness.canvasProps.onRunNode('other');
  await flush();
  expect(harness.calls.filter(([op]) => op === 'run' || op === 'run part').map(([op]) => op)).toEqual(['run part', 'run']);
  expect(harness.calls).not.toContainEqual(['show', 'other']);
  cancelBtn().onClick();
  harness.shortcuts.close({}, false);
  resolveRun('full-ack');
  await flush(4);
  expect(harness.replies).toContainEqual(['runs follow', 'full-ack']);
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'full-ack', step: '' });
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
});

it('auto-reloads clean idle workflows on watch updates, preserves undo/Runs, and warns on dirty/deleted/broken files', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wf2 = { inputs: {}, steps: { a: { use: 'noop' }, b: { use: 'noop' } }, outputs: {} };
  const wf3 = { inputs: {}, steps: { a: { use: 'noop' }, c: { use: 'noop' } }, outputs: {} };
  let pushWatch;
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  let showNode = { name: 'w', version: 'v1', workflow: wf1 };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield diskNodes;
    else if (operation === 'show') yield showNode;
    else if (operation === 'runs') yield [];
    else if (operation === 'run') yield 'r-snap';
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) {
        const next = await new Promise(resolve => { pushWatch = resolve; });
        yield next;
      }
    }
  })();

  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf1), revision: 'rev1', report: emptyReport });
  renderApp();

  // Clean idle update auto-reloads in place.
  diskNodes = [{ name: 'w', version: 'v2', workflow: wf2 }];
  showNode = diskNodes[0];
  pushWatch({ revision: 'rev2' });
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(wf2);
  expect(harness.canvasProps.revision).toBe('rev2');

  // Switch to Runs screen: watch update must not kick back to Canvas.
  const runsNav = findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Runs');
  runsNav.onClick();
  renderApp();
  diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
  showNode = diskNodes[0];
  pushWatch({ revision: 'rev3' });
  await flush(6);
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeNull();
  const canvasNav = findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Canvas');
  canvasNav.onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeTruthy();

  // Dismissing conflict still forces Run to execute the visible in-memory snapshot instead of disk name.
  const dismissBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Dismiss');
  dismissBtn.onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeNull();
  harness.canvasProps.onCheck({ document: content(wf2), revision: 'rev3', report: emptyReport });
  renderApp();
  harness.calls = [];
  const runBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary');
  runBtn.onClick();
  await flush(6);
  expect(harness.calls).toContainEqual(['run', wf2, {}, 'w', '']);

  // Live runs keep the editor available, including undo history on version sync.
  expect(harness.canvasProps.stepRun.id).toBe('r-snap');
  harness.canvasProps.onEdit(cur => ({ ...cur, doc: 'edited' }));
  renderApp();
  const undoBtn = () => findProps(harness.rendered, el => el.type === 'button' && el.props?.['aria-label'] === 'Undo');
  expect(undoBtn().disabled).toBe(false);
  diskNodes = [{ name: 'w', version: 'v4', workflow: { ...wf2, doc: 'edited' } }];
  pushWatch({ revision: 'rev4' });
  await flush(6);
  expect(undoBtn().disabled).toBe(false);

  // Deleted file shows non-destructive banner with Save as without wiping canvas.
  diskNodes = [];
  pushWatch({ revision: 'rev5' });
  await flush(6);
  expect(harness.canvasProps.workflow.doc).toBe('edited');
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('was removed on disk.');

  // Broken file shows non-destructive banner without wiping canvas.
  diskNodes = [{ name: 'w', version: '', doc: 'broken' }];
  pushWatch({ revision: 'rev6' });
  await flush(6);
  expect(harness.canvasProps.workflow.doc).toBe('edited');
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('has errors and could not be loaded.');
});

it('shows empty Run outputs hint only on finished workflow runs with no declared or returned outputs, and renders recovery jump buttons', async () => {
  const wf = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run') throw new Error('secret "api_key" is not stored; store it with inode secret set api_key');
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report: emptyReport });
  renderApp();

  // Trigger missing-secret error and verify Open Secrets jump button renders cleanly.
  const runBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary');
  runBtn.onClick();
  await flush(6);
  const secretAction = findProps(harness.rendered, el => el.type === DiagnosticAction && DiagnosticAction(el.props)?.props?.children === 'Open Secrets');
  expect(secretAction).toBeTruthy();

  // Open a finished empty-output workflow run -> shows hint.
  harness.canvasProps.onOpenRun('r-empty');
  renderApp();
  followRecord({ id: 'r-empty', node: 'w', state: 'done', workflow: wf, inputs: {}, outputs: {}, steps: {} });
  const outputs = () => findProps(harness.rendered, el => el.type === 'details' && el.props.className === 'report run-outputs');
  expect(outputs().open).toBe(false);
  expect(findProps(outputs().children, el => el.type === 'summary').children).toBe('Run outputs · None declared (showing last step)');
  expect(findProps(harness.rendered, el => el.props?.className === 'empty-outputs')).toBeTruthy();

  // Standalone node run (no workflow) -> does not show hint.
  followRecord({ id: 'r-empty', node: 'noop', state: 'done', inputs: {}, outputs: {} });
  expect(outputs().open).toBe(true);
  expect(findProps(harness.rendered, el => el.props?.className === 'empty-outputs')).toBeNull();

  // Failed workflow run -> does not show hint, and missing-plugin error renders Open Plugins button.
  followRecord({ id: 'r-empty', node: 'w', state: 'failed', workflow: wf, inputs: {}, outputs: {}, error: 'plugin "openai" is listed but not installed; Add the plugin again' });
  expect(findProps(harness.rendered, el => el.props?.className === 'empty-outputs')).toBeNull();
  expect(findProps(harness.rendered, el => el.type === DiagnosticAction && DiagnosticAction(el.props)?.props?.children === 'Open Plugins')).toBeTruthy();
});

it('sends basedOn to op.run for clean saved workflows and empty string for unsaved/conflicted ones (#3)', async () => {
  const wf = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run') yield 'r1';
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report: emptyReport });
  renderApp();
  harness.calls = [];
  findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary').onClick();
  await flush(6);
  expect(harness.calls).toContainEqual(['run', 'w', {}, 'w', 'v1']);
});

it('reconciles v3 after delayed save v2, reconciles on first watch frame, retries failed refresh, and compares full view (#4/#5/#6)', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wf2 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {}, doc: 'v2' };
  const wf3 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {}, doc: 'v3' };
  const wf3View = { ...wf3, view: { positions: { a: { x: 40, y: 80 } } } };
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  let showReply = { name: 'w', version: 'v1', workflow: wf1 };
  let resolveSave;
  let pushWatch;
  let failNextNodes = false;
  let nodesCalls = 0;
  vi.useFakeTimers();
  try {
    harness.callImpl = operation => (async function* () {
      if (operation === 'help') yield { tutorial: '', sources: [] };
      else if (operation === 'nodes') {
        nodesCalls++;
        if (failNextNodes) { failNextNodes = false; throw new Error('temporary failure'); }
        yield diskNodes;
      } else if (operation === 'show') yield showReply;
      else if (operation === 'runs') yield [];
      else if (operation === 'save') yield await new Promise(resolve => { resolveSave = resolve; });
      else if (operation === 'watch') {
        yield { revision: 'rev1' };
        while (true) yield await new Promise(resolve => { pushWatch = resolve; });
      }
    })();

    // First watch frame triggers a reconcile even before any change event.
    renderApp();
    await flush(6);
    expect(nodesCalls).toBeGreaterThanOrEqual(2);

    await harness.canvasProps.onOpen('w');
    renderApp();
    harness.canvasProps.onCheck({ document: content(wf1), revision: 'rev1', report: emptyReport });
    renderApp();

    // Failed refresh retries after 1500ms.
    const beforeFail = nodesCalls;
    failNextNodes = true;
    pushWatch({ revision: 'rev-fail' });
    await flush(6);
    expect(nodesCalls).toBe(beforeFail + 1);
    await vi.advanceTimersByTimeAsync(1500);
    await flush(6);
    expect(nodesCalls).toBeGreaterThanOrEqual(beforeFail + 2);

    // Delayed save v2 while v3 arrives on watch reconciles to v3 after save settles.
    harness.canvasProps.onEdit(() => wf2);
    renderApp();
    findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
    await flush(3);
    expect(typeof resolveSave).toBe('function');
    diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
    pushWatch({ revision: 'rev3' });
    await flush(4);
    expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeNull();
    resolveSave({ name: 'w', version: 'v2', workflow: wf2 });
    await flush(6);
    expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeTruthy();

    // Reload when w.flow became a non-workflow w.node retains draft safely without crashing.
    showReply = { name: 'w', doc: 'now a node' };
    findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Reload from disk').onClick();
    await flush(6);
    expect(harness.canvasProps.workflow).toEqual(wf2);
    expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('has errors and could not be loaded.');

    // Layout-only view disk change updates workflow cleanly when idle (not marked Unsaved).
    showReply = { name: 'w', version: 'v3', workflow: wf3 };
    diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
    pushWatch({ revision: 'rev3-fixed' });
    await flush(6);
    await harness.canvasProps.onOpen('w');
    await flush(6);
    diskNodes = [{ name: 'w', version: 'v4', workflow: wf3View }];
    pushWatch({ revision: 'rev4' });
    await flush(6);
    expect(harness.canvasProps.workflow).toEqual(wf3View);
    expect(findProps(harness.rendered, el => el.props?.className === 'save-state')?.children).toBe('Saved');
  } finally {
    vi.useRealTimers();
  }
});

it('preserves active Field draft across background refreshes and invalidates useProposal on revision change (#7/#8)', async () => {
  const { Field, useProposal } = await vi.importActual('./Canvas');

  // Test Field preserves uncommitted invalid JSON draft across text/prop updates.
  const fieldSlots = [];
  let fieldSlot = 0;
  let fieldEffects = [];
  const origSlots = harness.slots;
  const origSlot = harness.slot;
  const origEffects = harness.effects;
  const runWithSlots = (slots, fn) => {
    harness.slots = slots;
    harness.slot = 0;
    harness.effects = [];
    const out = fn();
    const effects = harness.effects;
    harness.slots = origSlots;
    harness.slot = origSlot;
    harness.effects = origEffects;
    for (const eff of effects) eff();
    return out;
  };
  let renderedField = runWithSlots(fieldSlots, () => Field({ label: 'data', port: { type: 'object', kind: 'object' }, value: undefined, onChange: () => {} }));
  const textarea = () => findProps(renderedField, el => el.type === 'textarea');
  textarea().onChange({ target: { value: '{broken', setCustomValidity: () => {} } });
  // Simulate background refresh changing text prop from '' to '{"a":1}'.
  renderedField = runWithSlots(fieldSlots, () => Field({ label: 'data', port: { type: 'object', kind: 'object' }, value: { a: 1 }, onChange: () => {} }));
  expect(textarea().value).toBe('{broken');

  // Test useProposal invalidates delayed op.check reply (and rescue) when revision changes mid-flight.
  const propSlots = [];
  let resolveCheck;
  const onEdit = vi.fn();
  harness.callImpl = operation => (async function* () {
    if (operation === 'check') yield await new Promise(resolve => { resolveCheck = resolve; });
  })();
  let propState = runWithSlots(propSlots, () => useProposal({ steps: {} }, onEdit, '(inline)', 'rev1'));
  const promise = propState[1](before => [{ workflow: { ...before, doc: 'next' }, path: ['steps', 'a', 'in', 'x'] }], () => ({ workflow: { steps: { rescued: { use: 'noop' } } }, message: 'rescued' }));
  await Promise.resolve();
  expect(typeof resolveCheck).toBe('function');
  // Revision advances before check resolves.
  propState = runWithSlots(propSlots, () => useProposal({ steps: {} }, onEdit, '(inline)', 'rev2'));
  resolveCheck({ problems: [], unchecked: [], references: [{ step: '(inline)/a', input: 'x', from: ['b', 'y'], path: ['steps', 'a', 'in', 'x'] }], nodes: {} });
  await promise;
  expect(onEdit).not.toHaveBeenCalled();
  propState = runWithSlots(propSlots, () => useProposal({ steps: {} }, onEdit, '(inline)', 'rev2'));
  expect(propState[0]?.message).toBe('The project changed; try again.');
});

it('reconciles v3 after batched-render save v2 without being blocked by render-snapshot saving (#C)', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wf2 = { ...wf1, doc: 'v2' };
  const wf3 = { ...wf1, doc: 'v3' };
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  let resolveSave;
  let pushWatch;
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield diskNodes;
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf1 };
    else if (operation === 'runs') yield [];
    else if (operation === 'save') yield await new Promise(resolve => { resolveSave = resolve; });
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) yield await new Promise(resolve => { pushWatch = resolve; });
    }
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onEdit(() => wf2);
  renderApp();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
  await flush(3);
  diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
  // Resolve save without re-rendering between save settle and refreshCatalog(true).
  resolveSave({ name: 'w', version: 'v2', workflow: wf2 });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  renderApp();
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('changed on disk.');
  expect(typeof pushWatch).toBe('function');
});

it('invalidates stale catalog replies on replace and safely handles Reload from disk fallback, delete, and v2->v3 confirmation (#D)', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wf2 = { ...wf1, doc: 'v2' };
  const wf3 = { ...wf1, doc: 'v3' };
  let resolveStaleNodes;
  let nodesStep = 0;
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  let showImpl = async () => ({ name: 'w', version: 'v1', workflow: wf1 });
  let pushWatch;
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') {
      nodesStep++;
      if (nodesStep === 3) yield await new Promise(resolve => { resolveStaleNodes = resolve; });
      else yield diskNodes;
    } else if (operation === 'show') yield await showImpl();
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) yield await new Promise(resolve => { pushWatch = resolve; });
    }
  })();

  renderApp();
  await flush(6);
  // Start an in-flight older op.nodes reply (nodesStep === 3), then open v3 which replaces and invalidates it.
  pushWatch({ revision: 'rev-stale' });
  await flush(2);
  expect(typeof resolveStaleNodes).toBe('function');
  showImpl = async () => ({ name: 'w', version: 'v3', workflow: wf3 });
  await harness.canvasProps.onOpen('w');
  renderApp();
  expect(harness.canvasProps.workflow).toEqual(wf3);
  resolveStaleNodes([{ name: 'w', version: 'v1', workflow: wf1 }]);
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(wf3);
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeNull();

  // Make draft dirty so v4 surfaces the conflict banner with Reload from disk.
  harness.canvasProps.onEdit(() => ({ ...wf3, doc: 'dirty-before-v4' }));
  renderApp();
  // Canceling another Open must not replay the older v1 catalog against v3.
  await harness.canvasProps.onOpen('w');
  renderApp();
  findProps(harness.rendered, el => el.props?.children === 'Keep editing').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeNull();

  // Reload when op.show throws (cycle) falls back to op.nodes and loads the valid workflow.
  diskNodes = [{ name: 'w', version: 'v4', workflow: wf2 }];
  showImpl = async () => { throw new Error('cycle detected'); };
  pushWatch({ revision: 'rev4' });
  await flush(6);
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeTruthy();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Reload from disk').onClick();
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard changes').onClick();
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(wf2);

  // Reload on deleted file falls back to op.nodes, shows deleted notice, and keeps draft.
  harness.canvasProps.onEdit(() => ({ ...wf2, doc: 'dirty-before-v5' }));
  renderApp();
  diskNodes = [{ name: 'w', version: 'v5', workflow: wf1 }];
  pushWatch({ revision: 'rev5' });
  await flush(6);
  diskNodes = [];
  showImpl = async () => { throw new Error('not found'); };
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Reload from disk').onClick();
  await flush(6);
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('was removed on disk.');
  expect(harness.canvasProps.workflow).toEqual({ ...wf2, doc: 'dirty-before-v5' });

  // Reload confirmation when disk advances v2 -> v3 while dialog is open does NOT restore stale v2.
  diskNodes = [{ name: 'w', version: 'v6', workflow: wf1 }];
  pushWatch({ revision: 'rev6' });
  await flush(6);
  harness.canvasProps.onEdit(() => ({ ...wf2, doc: 'local-dirty' }));
  renderApp();
  showImpl = async () => ({ name: 'w', version: 'v6', workflow: wf1 });
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Reload from disk').onClick();
  await flush(6);
  // Confirmation dialog is open; disk advances to v7 before user confirms.
  diskNodes = [{ name: 'w', version: 'v7', workflow: wf3 }];
  pushWatch({ revision: 'rev7' });
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard changes').onClick();
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual({ ...wf2, doc: 'local-dirty' });
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeTruthy();
});

it.each(['Save', 'Run'])('blocks %s for an unwired output in a closed inline editor', async action => {
  const workflow = { steps: { inner: { use: { outputs: { result: '' } } } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'w', version: 'v1', workflow: {} };
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  hasUnwiredOutputs.mockImplementationOnce(current => current === workflow);
  findProps(harness.rendered, el => el.type === 'button' && (action === 'Save' ? el.props.children === 'Save' : el.props.className === 'primary')).onClick();
  await flush();
  expect(harness.calls.some(([op]) => op === 'save' || op === 'run')).toBe(false);
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.role === 'alert'))).toContain('Connect each unwired output or choose Write value before continuing.');
});

it('retains drafts outside removable/morphed Field widgets, blocks Save/Run until discarded (#E)', async () => {
  const { Field } = await vi.importActual('./Canvas');
  const wf = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report: emptyReport });
  renderApp();

  const fieldSlots = [];
  const origSlots = harness.slots;
  const origSlot = harness.slot;
  const origEffects = harness.effects;
  const runField = fn => {
    harness.slots = fieldSlots;
    harness.slot = 0;
    harness.effects = [];
    const out = fn();
    const effects = harness.effects;
    harness.slots = origSlots;
    harness.slot = origSlot;
    harness.effects = origEffects;
    for (const eff of effects) eff();
    return out;
  };

  const renderField = port => runField(() => Field({
    label: 'flag',
    port,
    value: undefined,
    path: ['steps', 'a', 'in', 'flag'],
    drafts: harness.canvasProps.drafts,
    onDraftChange: harness.canvasProps.onDraftChange,
    onChange: () => {},
  }));

  const first = renderField({ type: 'object', kind: 'object' });
  findProps(first, el => el.type === 'textarea').onChange({ target: { value: '{broken', setCustomValidity: () => {} } });
  renderApp();
  // Switching port shape from object (JSON) to bool detaches and preserves the draft.
  renderField({ type: 'bool', kind: 'bool' });
  renderApp();

  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice draft-warning'))).toContain('{broken');
  expect(findProps(harness.rendered, el => el.props?.className === 'save-state')?.children).toBe('Unsaved');

  harness.calls = [];
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary').onClick();
  await flush(4);
  expect(harness.calls.some(([opName]) => opName === 'save' || opName === 'run')).toBe(false);

  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard draft').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice draft-warning')).toBeNull();
  expect(findProps(harness.rendered, el => el.props?.className === 'save-state')?.children).toBe('Saved');
});

it('separates run pushes from catalog changes and refreshes both after a watch reconnect', async () => {
  vi.useFakeTimers();
  try {
    let push, disconnect, runs = 7;
    harness.callImpl = op => (async function* () {
      if (op === 'nodes' || op === 'runs') yield [];
      if (op === 'watch') {
        yield { revision: 'same', runs };
        while (true) yield await new Promise((resolve, reject) => { push = resolve; disconnect = reject; });
      }
    })();
    renderApp();
    await flush(10);
    const catalog = harness.canvasProps.catalog;
    const initial = harness.canvasProps.revision;
    button('Runs').onClick();
    renderApp();
    const first = screenProps(Runs).runsRevision;
    harness.calls = [];
    push({ revision: 'same', runs: ++runs });
    await flush();
    const second = screenProps(Runs).runsRevision;
    expect(second).not.toBe(first);
    button('When').onClick();
    renderApp();
    expect(screenProps(When)).toMatchObject({ revision: initial, runsRevision: second });
    button('Canvas').onClick();
    renderApp();
    expect(harness.canvasProps.catalog).toBe(catalog);
    expect(harness.canvasProps.revision).toBe(initial);
    expect(harness.calls).not.toContainEqual(['nodes']);
    disconnect(new Error('offline'));
    await flush();
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(harness.calls.filter(([op]) => op === 'nodes')).toHaveLength(1);
    const reconnected = harness.canvasProps.revision;
    expect(reconnected).not.toBe(initial);
    button('When').onClick();
    renderApp();
    expect(screenProps(When).runsRevision).not.toBe(second);
    expect(screenProps(When).revision).toBe(reconnected);
    button('Plugins').onClick();
    renderApp();
    expect(screenProps(Plugins).revision).toBe(reconnected);
  } finally { vi.useRealTimers(); }
});

it('propagates revision to When and Secrets and refreshes them on revision change (#J)', async () => {
  let pushWatch;
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [];
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) yield await new Promise(resolve => { pushWatch = resolve; });
    }
  })();
  renderApp();
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'When').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.type === When)?.revision).toBe('rev1');
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Secrets').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.type === Secrets)?.revision).toBe('rev1');
  pushWatch({ revision: 'rev2' });
  await flush(6);
  expect(findProps(harness.rendered, el => el.type === Secrets)?.revision).toBe('rev2');

  const { Secrets: RealSecrets } = await vi.importActual('./Secrets');
  const { When: RealWhen } = await vi.importActual('./When');
  const secSlots = [];
  harness.calls = [];
  for (const revision of ['r1', 'r2']) runIn(secSlots, () => RealSecrets({ pending: [], fail: vi.fn(), revision }));
  expect(harness.calls).toEqual([['secret list'], ['secret list']]);

  const whenSlots = [];
  runIn(whenSlots, () => RealWhen({ catalog: [], onSave: () => {}, perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, showRun: () => {}, showRuns: () => {}, revision: 'r1' }));
  expect(harness.proposalRevision).toBe('r1');
  runIn(whenSlots, () => RealWhen({ catalog: [], onSave: () => {}, perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, showRun: () => {}, showRuns: () => {}, revision: 'r2' }));
  expect(harness.proposalRevision).toBe('r2');
  const hasRev2Dep = whenSlots.some(slot => Array.isArray(slot?.deps) && slot.deps.includes('r2'));
  expect(hasRev2Dep).toBe(true);
});

it('renders box Field socket (#E3), rejects inline (inline)/b cycle in useProposal (#E2), and detaches json->structured valid drafts (#E1)', async () => {
  const { Field, useProposal } = await vi.importActual('./Canvas');

  // E3: box Field renders socket element, not the imported handle function.
  const boxTree = runIn([], () => Field({
    label: 'fn',
    port: { type: 'node() gives text', kind: 'node' },
    value: undefined,
    path: ['steps', 'a', 'in', 'fn'],
    socket: () => ({ type: 'span', props: { 'data-socket': 'ok' } }),
    onChange: () => {},
  }));
  expect(findProps(boxTree, el => el.props?.['data-socket'] === 'ok')).toBeTruthy();

  // E2: inline editor useProposal checks against (inline)/b and rejects cycles.
  const propSlots = [];
  const onEdit = vi.fn();
  harness.callImpl = operation => (async function* () {
    if (operation === 'check') yield { problems: [{ step: '(inline)/b', input: 'after', message: 'cycle detected' }], unchecked: [], references: [], nodes: {} };
  })();
  let propState = runIn(propSlots, () => useProposal({ steps: { a: { use: 'noop' }, b: { use: 'noop' } } }, onEdit, '(inline)', 'rev1'));
  await propState[1](before => ({ workflow: { ...before, steps: { ...before.steps, b: { use: 'noop', after: ['a'] } } }, path: ['steps', 'b', 'after'] }));
  expect(onEdit).not.toHaveBeenCalled();
  propState = runIn(propSlots, () => useProposal({ steps: { a: { use: 'noop' }, b: { use: 'noop' } } }, onEdit, '(inline)', 'rev1'));
  expect(propState[0]?.message).toBe('cycle detected');

  // E1: valid JSON in generic object textarea detaches when schema narrows to structured object{...}.
  const wf = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report: emptyReport });
  renderApp();

  const fieldSlots = [];
  const renderField = port => runIn(fieldSlots, () => Field({
    label: 'cfg',
    port,
    value: undefined,
    path: ['steps', 'a', 'in', 'cfg'],
    drafts: harness.canvasProps.drafts,
    onDraftChange: harness.canvasProps.onDraftChange,
    onChange: () => {},
  }));
  const generic = renderField({ type: 'object', kind: 'object' });
  findProps(generic, el => el.type === 'textarea').onChange({ target: { value: '{"a":1}', setCustomValidity: () => {} } });
  renderApp();
  renderField({ type: 'object', kind: 'object', fields: { a: 'number' } });
  renderApp();
  const warning = findProps(harness.rendered, el => el.props?.className === 'notice draft-warning');
  expect(findProps(warning.children, el => el.type === 'code')?.children).toBe('{"a":1}');
  harness.calls = [];
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary').onClick();
  await flush(4);
  expect(harness.calls.some(([opName]) => opName === 'save' || opName === 'run')).toBe(false);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard draft').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice draft-warning')).toBeNull();
});

it('scopes detached/invalid draft blocking in validPart to upstream steps and inputs (#E4)', async () => {
  const wf = { inputs: { msg: { type: 'text', default: 'hi' } }, steps: { a: { use: 'noop', in: { text: '=inputs.msg' } }, b: { use: 'noop' } }, outputs: {} };
  const report = {
    ...emptyReport,
    references: [{ step: '(inline)/a', input: 'text', from: ['inputs', 'msg'], path: ['steps', 'a', 'in', 'text'] }],
  };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'part-1';
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report });
  renderApp();

  // Detached draft on unrelated step b must NOT block Run to here on step a.
  harness.canvasProps.onDraftChange('draft-b', { path: ['steps', 'b', 'in', 'x'], text: '{bad', error: 'bad json', shape: 'object', controlKind: 'json', rootStep: 'b', rootInput: '', detached: true });
  renderApp();
  harness.calls = [];
  harness.canvasProps.onRunPart('a');
  await flush(6);
  expect(harness.calls.some(([opName, , step]) => opName === 'run part' && step === 'a')).toBe(true);
  followRecord({ id: 'part-1', state: 'done', finished: 'now' });

  // Detached draft on upstream input msg MUST block Run to here on step a.
  harness.canvasProps.onDraftChange('draft-b', null);
  harness.canvasProps.onDraftChange('draft-msg', { path: ['inputs', 'msg', 'default'], text: 'x', error: '', shape: 'text', controlKind: 'text', rootStep: '', rootInput: 'msg', detached: true });
  renderApp();
  harness.calls = [];
  harness.canvasProps.onRunPart('a');
  await flush(6);
  expect(harness.calls.some(([opName]) => opName === 'run part')).toBe(false);
});

it('discards stale Open after watch auto-reload, guards Reload on reverted disk, and populates catalog after New during startup (#D1/#D2)', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wf2 = { ...wf1, doc: 'v2' };
  const wf3 = { ...wf1, doc: 'v3' };
  let resolveNodes;
  let resolveShow;
  let pushWatch;
  let nodesCall = 0;
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') {
      nodesCall++;
      if (nodesCall === 1) yield await new Promise(resolve => { resolveNodes = resolve; });
      else yield diskNodes;
    } else if (operation === 'show') yield await new Promise(resolve => { resolveShow = resolve; });
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) yield await new Promise(resolve => { pushWatch = resolve; });
    }
  })();

  // D2: clicking New while startup op.nodes is pending still populates catalog when op.nodes resolves.
  renderApp();
  await flush(2);
  expect(typeof resolveNodes).toBe('function');
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'New').onClick();
  renderApp();
  resolveNodes(diskNodes);
  await flush(6);
  expect(harness.canvasProps.catalog).toEqual(diskNodes);

  // Open v1 cleanly, then start a delayed Open('w') returning stale v1 while watch auto-reloads v3.
  const openPromise = harness.canvasProps.onOpen('w');
  await flush(2);
  resolveShow({ name: 'w', version: 'v1', workflow: wf1 });
  await openPromise;
  await flush(4);
  const delayedOpen = harness.canvasProps.onOpen('w');
  await flush(2);
  const staleShow = resolveShow;
  diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
  pushWatch({ revision: 'rev3' });
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(wf3);
  staleShow({ name: 'w', version: 'v1', workflow: wf1 });
  await delayedOpen;
  await flush(4);
  expect(harness.canvasProps.workflow).toEqual(wf3);

  // D1: Reload confirmation after disk reverted v3 -> v3 (clearing diskChange) retains draft and does NOT restore stale v2.
  harness.canvasProps.onEdit(() => ({ ...wf3, doc: 'local-dirty' }));
  renderApp();
  diskNodes = [{ name: 'w', version: 'v2', workflow: wf2 }];
  pushWatch({ revision: 'rev2' });
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Reload from disk').onClick();
  await flush(2);
  resolveShow({ name: 'w', version: 'v2', workflow: wf2 });
  await flush(6);
  // Disk reverts back to v3 (matches opened.version), clearing diskChange while confirmation is open.
  diskNodes = [{ name: 'w', version: 'v3', workflow: wf3 }];
  pushWatch({ revision: 'rev3-back' });
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard changes').onClick();
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual({ ...wf3, doc: 'local-dirty' });
});

it('synchronously flushes blurred editor commit before Save and Run (#1)', async () => {
  const wf1 = { inputs: {}, steps: { a: { use: 'text.upper', in: { text: 'one' } } }, outputs: {} };
  const wf2 = { inputs: {}, steps: { a: { use: 'text.upper', in: { text: 'two' } } }, outputs: {} };
  const wf3 = { inputs: {}, steps: { a: { use: 'text.upper', in: { text: 'three' } } }, outputs: {} };
  let diskNodes = [{ name: 'w', version: 'v1', workflow: wf1 }];
  let pendingValue = wf1;
  harness.callImpl = (operation, ...args) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield diskNodes;
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf1 };
    else if (operation === 'runs') yield [];
    else if (operation === 'save') {
      const savedWf = args[2];
      diskNodes = [{ name: 'w', version: 'v2', workflow: savedWf }];
      yield diskNodes[0];
    } else if (operation === 'run') yield 'run-3';
    else if (operation === 'watch') await new Promise(() => {});
  })();

  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf1), revision: '', report: emptyReport });
  renderApp();

  const origDesc = Object.getOwnPropertyDescriptor(document, 'activeElement');
  const activeEl = {
    closest: selector => selector.includes('.canvas-layout') ? activeEl : null,
    blur: () => {
      harness.canvasProps.onEdit(() => pendingValue);
      renderApp();
    },
  };
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => activeEl });
  try {
    // Focus stays on edited input when clicking Save -> flush commits "two" before op.save runs.
    pendingValue = wf2;
    harness.calls = [];
    findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
    await flush(6);
    expect(harness.calls).toContainEqual(['save', 'w', 'v1', wf2]);
    expect(findProps(harness.rendered, el => el.props?.className === 'save-state')?.children).toBe('Saved');

    // Focus stays on edited input when clicking Run -> flush commits "three", check runs on "three", op.run receives "three".
    pendingValue = wf3;
    harness.calls = [];
    findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary').onClick();
    await flush(4);
    expect(harness.calls.some(([opName]) => opName === 'run')).toBe(false);
    expect(harness.canvasProps.workflow).toEqual(wf3);
    harness.canvasProps.onCheck({ document: content(wf3), revision: '', report: emptyReport });
    renderApp();
    await flush(6);
    const runCalls = harness.calls.filter(([opName]) => opName === 'run');
    expect(runCalls).toEqual([['run', wf3, {}, 'w', '']]);
  } finally {
    if (origDesc) Object.defineProperty(document, 'activeElement', origDesc);
    else delete document.activeElement;
  }
});

it('rejects stale Discard changes replacements for same and different workflows (#2) and reconciles after Keep editing (#7)', async () => {
  const wfA1 = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: {} };
  const wfA2 = { ...wfA1, doc: 'v2' };
  const wfA3 = { ...wfA1, doc: 'v3' };
  const wfB1 = { inputs: {}, steps: { b: { use: 'noop' } }, outputs: {} };
  const wfB2 = { ...wfB1, doc: 'b-v2' };
  let diskNodes = [{ name: 'A', version: 'v1', workflow: wfA1 }, { name: 'B', version: 'v1', workflow: wfB1 }];
  let showMap = { A: { name: 'A', version: 'v1', workflow: wfA1 }, B: { name: 'B', version: 'v1', workflow: wfB1 } };
  let delayNodes = false;
  let resolveNodes;
  let pushWatch;
  harness.callImpl = (operation, arg) => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') {
      if (delayNodes) { delayNodes = false; yield await new Promise(resolve => { resolveNodes = resolve; }); }
      else yield diskNodes;
    } else if (operation === 'show') yield showMap[arg];
    else if (operation === 'runs') yield [];
    else if (operation === 'watch') {
      yield { revision: 'rev1' };
      while (true) yield await new Promise(resolve => { pushWatch = resolve; });
    }
  })();

  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('A');
  renderApp();
  const dirtyDraft = { ...wfA1, doc: 'dirty-local' };
  harness.canvasProps.onEdit(() => dirtyDraft);
  renderApp();

  // #2 (same workflow): open A@v1 while dirty, watch delivers A@v3 before Discard changes.
  await harness.canvasProps.onOpen('A');
  renderApp();
  diskNodes = [{ name: 'A', version: 'v3', workflow: wfA3 }, { name: 'B', version: 'v1', workflow: wfB1 }];
  pushWatch({ revision: 'rev3' });
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard changes').onClick();
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(dirtyDraft);
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('changed on disk.');

  // #2 (different workflow): open B@v1 while A is dirty, watch updates B to B@v2 before Discard changes.
  await harness.canvasProps.onOpen('B');
  renderApp();
  diskNodes = [{ name: 'A', version: 'v3', workflow: wfA3 }, { name: 'B', version: 'v2', workflow: wfB2 }];
  pushWatch({ revision: 'rev4' });
  await flush(6);
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Discard changes').onClick();
  await flush(6);
  expect(harness.canvasProps.workflow).toEqual(dirtyDraft);

  // #7: delay watch v2 op.nodes, click Open, click Keep editing, release v2 -> catalog updates and conflict banner appears.
  diskNodes = [{ name: 'A', version: 'v1', workflow: wfA1 }, { name: 'B', version: 'v2', workflow: wfB2 }];
  pushWatch({ revision: 'rev5' });
  await flush(6);
  delayNodes = true;
  diskNodes = [{ name: 'A', version: 'v2', workflow: wfA2 }, { name: 'B', version: 'v2', workflow: wfB2 }];
  pushWatch({ revision: 'rev6' });
  await flush(2);
  expect(typeof resolveNodes).toBe('function');
  await harness.canvasProps.onOpen('A');
  renderApp();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Keep editing').onClick();
  renderApp();
  resolveNodes(diskNodes);
  await flush(6);
  expect(harness.canvasProps.catalog).toEqual(diskNodes);
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('changed on disk.');
});

it('excludes detached top-level outputs drafts from validPart while still blocking Save and Run (#8)', async () => {
  const wf = { inputs: {}, steps: { a: { use: 'noop' } }, outputs: { res: '' } };
  harness.callImpl = operation => (async function* () {
    if (operation === 'help') yield { tutorial: '', sources: [] };
    else if (operation === 'nodes') yield [{ name: 'w', version: 'v1', workflow: wf }];
    else if (operation === 'show') yield { name: 'w', version: 'v1', workflow: wf };
    else if (operation === 'runs') yield [];
    else if (operation === 'run part') yield 'part-out';
    else if (operation === 'watch') await new Promise(() => {});
  })();
  renderApp();
  await flush(6);
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(wf), revision: '', report: emptyReport });
  renderApp();

  harness.canvasProps.onDraftChange('draft-out', {
    path: ['outputs', 'res'], text: '{bad', error: 'bad json', shape: 'any', controlKind: 'json',
    rootStep: '', rootInput: '', rootOutput: 'res', detached: true,
  });
  renderApp();
  harness.calls = [];
  findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Save').onClick();
  findProps(harness.rendered, el => el.type === 'button' && el.props?.type === 'button' && el.props?.className === 'primary').onClick();
  await flush(4);
  expect(harness.calls.some(([opName]) => opName === 'save' || opName === 'run')).toBe(false);

  harness.calls = [];
  harness.canvasProps.onRunPart('a');
  await flush(6);
  expect(harness.calls.some(([opName, , step]) => opName === 'run part' && step === 'a')).toBe(true);
});

it.each(['show', 'fallback'])('keeps the draft when a catalog refresh overtakes Open via %s', async route => {
  const old = { name: 'B', version: 'v1', workflow: { doc: 'old' } };
  const nodes = route === 'show' ? [{ ...old, version: 'v2', workflow: { doc: 'new' } }] : [];
  let release, openingB = false;
  harness.callImpl = op => (async function* () {
    if (op === 'show') {
      openingB = true;
      if (route === 'fallback') throw new Error('cycle');
    }
    if (op === 'nodes' && !openingB) yield [old];
    else if (op === 'show' || (op === 'nodes' && !release)) yield await new Promise(resolve => { release = resolve; });
    else if (op === 'nodes') yield nodes;
  })();
  renderApp();
  await flush();
  harness.canvasProps.onEdit({ doc: 'local' });
  renderApp();
  const opening = harness.canvasProps.onOpen('B');
  await flush();
  await harness.canvasProps.onCatalogChanged();
  renderApp();
  release(route === 'show' ? old : [old]);
  await opening;
  renderApp();
  findProps(harness.rendered, el => el.props?.children === 'Discard changes')?.onClick();
  await flush();
  expect(harness.canvasProps.catalog).toEqual(nodes);
  expect(harness.canvasProps.workflow).toEqual({ doc: 'local' });
});

it.each(['disk banner', 'inline editor'])('saves the edit committed by blur from the %s Save as button', async source => {
  const before = { doc: 'one' }, after = { doc: 'two' };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'w', version: 'v1', workflow: before };
    if (op === 'nodes') yield [];
    if (op === 'save') yield { name: 'copy', version: 'v2', workflow: after };
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  await harness.canvasProps.onCatalogChanged();
  renderApp();
  let tree = harness.rendered;
  let edit = () => { harness.canvasProps.onEdit(after); renderApp(); };
  if (source === 'inline editor') {
    const { Field } = await vi.importActual('./Canvas');
    const box = runIn([], () => Field({ port: { kind: 'node' }, value: { use: before }, onSave: harness.canvasProps.onSave, propose: vi.fn() }));
    const inline = box.props.children.find(el => el?.props?.workflow === before);
    const slots = [];
    const render = workflow => runIn(slots, () => inline.type({ ...inline.props, workflow }));
    findProps(render(before), el => el.props?.className === 'open-box nodrag').onClick();
    tree = render(before);
    edit = () => render(after);
  }
  document.activeElement = { closest: () => true, blur: edit };
  findProps(tree, el => el.props?.children === 'Save as').onClick();
  renderApp();
  findProps(harness.rendered, el => el.props?.['aria-label'] === 'Workflow name').onChange({ target: { value: 'copy' } });
  renderApp();
  findProps(harness.rendered, el => el.type === 'form').onSubmit({ preventDefault() {} });
  await flush();
  expect(harness.calls).toContainEqual(['save', 'copy', '', after]);
});

it('rechecks required run inputs after blur and submits the corrected value once', async () => {
  const workflow = { inputs: { count: { type: 'number', kind: 'number' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'w', version: 'v1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'w', inputs: null }];
    if (op === 'runs show') yield { inputs: { count: 1 } };
    if (op === 'run') yield 'r';
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  await toolbarInputs().onClick();
  await flush();
  const field = () => findProps(harness.rendered, el => el.props?.label === 'count');
  const requiredLabel = () => findProps(harness.rendered, el => el.type === 'small' && el.props.children === 'Required');
  const reportValidity = vi.fn(() => false);
  document.querySelector = selector => selector === '#run-inputs :invalid' && field()?.required ? { reportValidity } : null;
  const submit = async value => {
    document.activeElement = { closest: selector => selector.includes('#run-inputs'), blur: () => { field().onChange(value); renderApp(); } };
    findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault() {} });
    await flush();
  };
  expect(field().value).toBe(1);
  // Keep the label in place so blur cannot move Start run between pointerdown and click.
  expect(requiredLabel()).toBeTruthy();
  await submit(undefined);
  expect(requiredLabel()).toBeTruthy();
  expect(harness.calls.some(([op]) => op === 'run')).toBe(false);
  expect(reportValidity).toHaveBeenCalledOnce();
  toolbarRun().onClick();
  await flush();
  expect(reportValidity).toHaveBeenCalledTimes(2);
  expect(harness.calls.some(([op]) => op === 'run')).toBe(false);
  await submit(2);
  expect(harness.calls.filter(([op]) => op === 'run')).toEqual([['run', 'w', { count: 2 }, 'w', 'v1']]);
});

it('removes the exact confirmed double-suffix file and tracks that workflow until completion', async () => {
  const delayed = Promise.withResolvers();
  const node = { name: 'x.flow', version: 'identical', workflow: {} };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [node, { ...node, name: 'x' }];
    if (op === 'workflow remove') await delayed.promise;
  })();
  renderApp();
  await flush(8);
  harness.canvasProps.onRemoveWorkflow(node);
  renderApp();
  expect(JSON.stringify(findProps(harness.rendered, el => el.props?.label === 'Remove workflow?'))).toContain('x.flow.flow');
  button('Remove workflow').onClick();
  renderApp();
  expect(harness.calls).toContainEqual(['workflow remove', 'x.flow.flow', 'identical']);
  expect(harness.canvasProps.removingWorkflows).toContain('workflow remove:x.flow');
  delayed.resolve();
  await flush(10);
  expect(harness.canvasProps.removingWorkflows).not.toContain('workflow remove:x.flow');
});

it.each(['removed', 'conflict', 'referenced'])('confirms workflow removal against its catalog version (%s)', async outcome => {
  const workflow = { steps: { read: { use: 'noop' } } };
  const node = { name: 'saved', version: 'v1', workflow };
  const diagnostic = outcome === 'conflict' ? 'saved changed on disk' : 'trigger daily uses saved';
  let nodes = [node];
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield node;
    if (op === 'nodes') yield nodes;
    if (op === 'workflow remove') {
      if (outcome !== 'removed') throw Object.assign(new Error(diagnostic), { kind: outcome });
      nodes = [];
    }
  })();
  await openSaved(workflow);
  harness.canvasProps.onRemoveWorkflow(node);
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.label === 'Remove workflow?')).toBeTruthy();
  expect(harness.calls).toEqual([]);
  button('Remove workflow').onClick();
  await flush(10);
  expect(harness.calls[0]).toEqual(['workflow remove', 'saved.flow', 'v1']);
  expect(harness.calls.some(([op]) => op === 'nodes')).toBe(outcome !== 'referenced');
  expect(harness.canvasProps.workflow).toEqual(workflow);
  if (outcome === 'removed') {
    expect(harness.canvasProps.catalog).toEqual([]);
    expect(JSON.stringify(findProps(harness.rendered, el => el.props?.className === 'notice disk-change'))).toContain('was removed on disk');
  } else expect(findProps(harness.rendered, el => el.props?.role === 'alert').children[0].props.children[0]).toBe(diagnostic);
});

it.each(['v1', undefined])('only offers confirmed repair for a broken workflow with a version (%s)', async version => {
  const broken = { name: 'broken', problem: 'broken.flow: invalid syntax', version };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [broken];
    if (op === 'save') throw new Error('File changed');
  })();
  renderApp();
  await flush(10);
  const snapshot = harness.canvasProps.workflow;
  button('Save').onClick();
  renderApp();
  findProps(harness.rendered, el => el.props?.['aria-label'] === 'Workflow name').onChange({ target: { value: 'broken' } });
  renderApp();
  const submit = () => findProps(harness.rendered, el => el.type === 'form').onSubmit({ preventDefault() {} });
  submit();
  renderApp();
  const saves = () => harness.calls.filter(([op]) => op === 'save');
  if (version) {
    expect(saves()).toHaveLength(0);
    expect(findProps(harness.rendered, el => el.props?.children === broken.problem)).toBeTruthy();
    findProps(harness.rendered, el => el.props?.label === 'Replace broken workflow?').onClose();
    renderApp();
    expect(saves()).toHaveLength(0);
    submit();
    renderApp();
    button('Replace workflow').onClick();
  } else expect(button('Replace workflow')).toBeNull();
  await flush();
  expect(saves()).toEqual([['save', 'broken', version || '', snapshot]]);
  expect(findProps(harness.rendered, el => el.props?.label === 'Save workflow')).toBeTruthy();
});

it('edits the workflow description in the toolbar and undoes a focus visit together', () => {
  renderApp();
  const toolbar = findProps(harness.rendered, el => el.props?.className?.split(' ').includes('toolbar'));
  const field = findProps(toolbar.children, el => el.props?.['aria-label'] === 'Workflow description');
  expect(field.placeholder).toBe('Add a description…');
  field.onFocus();
  field.onChange({ target: { value: 'A' } });
  field.onChange({ target: { value: 'A workflow' } });
  renderApp();
  expect(harness.canvasProps.workflow.doc).toBe('A workflow');
  harness.shortcuts.undo();
  renderApp();
  expect(harness.canvasProps.workflow.doc).toBeUndefined();
});

it('inspects an available plugin on Canvas and refreshes the catalog and install log after confirmation', async () => {
  const plugin = { name: 'api', source: 'api', version: '1' };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [];
    if (op === 'add') yield 'Installed api';
  })();
  renderApp();
  await flush();
  const search = () => harness.replyHandlers.findLast(([op]) => op === 'search')[1];
  const receive = search();
  receive([plugin]);
  renderApp();
  expect(harness.canvasProps.availablePlugins).toEqual([plugin]);
  inspectSourceWith.mockImplementationOnce(({ setDraft, source }) => setDraft({ source }));
  harness.canvasProps.onAddPlugin('api');
  renderApp();
  expect(inspectSourceWith).toHaveBeenCalledWith(expect.objectContaining({ source: 'api', install: expect.any(Function) }));
  expect(harness.canvasProps).toBeTruthy();
  const inspection = findProps(harness.rendered, el => el.type === PluginInspection);
  expect(inspection.draft).toEqual({ source: 'api' });
  expect(harness.calls.some(([op]) => op === 'add')).toBe(false);
  await inspection.change('add', inspection.draft, plugin);
  inspection.setDraft(null);
  renderApp();
  expect(search()).not.toBe(receive);
  findProps(harness.rendered, el => el.props?.children === 'Plugins').onClick();
  renderApp();
  expect(findProps(harness.rendered, el => el.type === Plugins)).toMatchObject({ log: 'Installed api' });
});

it('inspects plugin workflows read-only and restores unsaved edits on Back or Escape', async () => {
  const workflow = { inputs: {}, steps: { call: { use: 'noop' } } };
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, workflow };
  })();
  renderApp();
  harness.canvasProps.onEdit({ doc: 'keep me' });
  renderApp();
  for (const action of ['Back', 'Escape']) {
    await harness.canvasProps.onInspect('api.example');
    renderApp();
    expect(harness.canvasProps).toMatchObject({ readOnlyMode: 'plugin', workflow });
    expect(harness.canvasProps.onEdit).toBeUndefined();
    expect(findProps(harness.rendered, el => el.props?.children === 'Save a copy')).toBeTruthy();
    if (action === 'Back') findProps(harness.rendered, el => el.props?.children === 'Back to editing').onClick();
    else harness.shortcuts.close({}, false);
    renderApp();
    expect(harness.canvasProps.workflow.doc).toBe('keep me');
    expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  }
});

it('runs a catalog node with no inputs immediately', async () => {
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, inputs: {} };
    if (op === 'run') yield 'r1';
  })();
  renderApp();
  await harness.canvasProps.onRunNode('noop');
  renderApp();
  expect(harness.calls).toContainEqual(['run', 'noop', {}, 'noop', '']);
  expect(harness.replies).toContainEqual(['runs follow', 'r1']);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
});

it('prefills only declared standalone inputs and runs independently of editor validation', async () => {
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, inputs: { text: { kind: 'text' }, extra: { kind: 'text', optional: true } } };
    if (op === 'runs') yield [{ id: 'prior', node: 'upper', inputs: null }];
    if (op === 'runs show') yield { inputs: { text: 'last', old: 1 } };
    if (op === 'run') yield 'r2';
  })();
  renderApp();
  harness.canvasProps.onCheck({ document: content(harness.canvasProps.workflow), report: { ...emptyReport, problems: [{}] } });
  await harness.canvasProps.onRunNode('upper');
  renderApp();
  const form = () => findProps(harness.rendered, el => el.props?.id === 'run-inputs');
  expect(findProps(form().children, el => el.type === 'h2').children).toBe('Run upper');
  const text = findProps(form().children, el => el.props?.label === 'text');
  expect(text.value).toBe('last');
  expect(findProps(form().children, el => el.props?.label === 'extra').required).toBe(false);
  text.onChange('next');
  renderApp();
  form().onSubmit({ preventDefault() {} });
  await flush();
  expect(harness.calls).toContainEqual(['run', 'upper', { text: 'next' }, 'upper', '']);
  expect(harness.replies).toContainEqual(['runs follow', 'r2']);
});

it('groups workflow run inputs by card while submitting flat values', async () => {
  const workflow = { inputs: { a: 'text', b: 'text' }, view: { cards: { inputs: [{ id: 'in2', title: 'Options', ports: ['b'] }] } } };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  findProps(harness.rendered, el => el.type === 'button' && el.props.className === 'primary').onClick();
  await flush();
  const form = () => findProps(harness.rendered, el => el.props?.id === 'run-inputs');
  for (const [label, title] of [['a', 'Inputs'], ['b', 'Options']]) {
    const group = findProps(form().children, el => el.props?.className === 'run-group' && el.props.children[0].props.children === title);
    findProps(group.children, el => el.props?.label === label).onChange(label);
  }
  renderApp();
  form().onSubmit({ preventDefault() {} });
  await flush();
  expect(harness.calls).toContainEqual(['run', workflow, { a: 'a', b: 'b' }, 'Unsaved workflow', '']);
});

it('checks every Inputs card and its selected inspector for Run to here, excluding unrelated steps', async () => {
  const workflow = { inputs: { a: 'text', b: 'text' }, steps: { x: { use: 'noop' }, y: { use: 'noop' } },
    view: { cards: { inputs: [{ id: 'in2', ports: ['b'] }] } } };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  const reportValidity = vi.fn();
  const extra = handle(['cards', 'inputs', 'in2']);
  let selected = extra, invalidCard = extra;
  document.querySelectorAll = selector => selector.includes('.react-flow__node') ? [handle(['inputs']), extra, handle(['steps', 'y'])].map(id => ({
    getAttribute: () => id,
    querySelector: () => invalidCard === id ? { reportValidity } : null,
  })).concat(selector.includes('.editor-inspector') ? [{ getAttribute: () => selected, querySelector: () => ({ reportValidity }) }] : []) : [];
  harness.canvasProps.onRunPart('x');
  invalidCard = '';
  harness.canvasProps.onRunPart('x');
  expect(reportValidity).toHaveBeenCalledTimes(2);
  selected = handle(['steps', 'y']);
  harness.canvasProps.onRunPart('x');
  await flush();
  expect(harness.calls.filter(([op]) => op === 'run part')).toHaveLength(1);
});

it('saves the inspected workflow as a new editable copy', async () => {
  const workflow = { doc: 'Plugin example', steps: { a: { use: 'noop' } } };
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show' || op === 'save') yield { name, workflow, version: name === 'copy' ? 'v1' : '' };
  })();
  renderApp();
  await harness.canvasProps.onInspect('api.example');
  renderApp();
  findProps(harness.rendered, el => el.props?.children === 'Save a copy').onClick();
  renderApp();
  findProps(harness.rendered, el => el.props?.['aria-label'] === 'Workflow name').onChange({ target: { value: 'copy' } });
  renderApp();
  findProps(harness.rendered, el => el.type === 'form').onSubmit({ preventDefault() {} });
  await flush(12);
  expect(harness.calls).toContainEqual(['save', 'copy', '', workflow]);
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  expect(findProps(harness.rendered, el => el.type === 'strong' && el.props.children === 'copy')).toBeTruthy();
});

function followRecord(record) {
  harness.replyHandlers.findLast(([operation]) => operation === 'runs follow')[1](record);
  renderApp();
}

it('runs the reviewed saved version and returns to the unsaved editor without importing or attaching results', async () => {
  const editor = { doc: 'Keep this', view: { positions: { a: { x: 5, y: 8 } } } };
  const other = { steps: { b: { use: 'noop' } }, view: { positions: {} } };
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, version: 'v1', workflow: other };
    if (op === 'run') yield 'r';
  })();
  renderApp();
  harness.canvasProps.onEdit(editor);
  renderApp();
  await harness.canvasProps.onRunNode('other');
  renderApp();
  expect(harness.calls).toContainEqual(['run', 'other', {}, 'other', 'v1']);
  followRecord({ id: 'r', node: 'other', workflow: other, state: 'done', finished: '2026-01-01' });
  expect(harness.canvasProps.workflow).toEqual(other);
  findProps(harness.rendered, el => el.props?.children === 'Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.workflow).toEqual(editor);
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  expect(harness.canvasProps.stepRun).toBeNull();
  expect(harness.calls.filter(([op]) => op === 'show')).toHaveLength(1);
});

it('ignores nested form submits, pins the reviewed version and returns to plugin inspection', async () => {
  const workflow = { doc: 'Read only' };
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield name === 'api.demo' ? { name, workflow } : { name, inputs: { text: 'text' }, version: 'v7' };
    if (op === 'run') yield 'r';
  })();
  renderApp();
  await harness.canvasProps.onInspect('api.demo');
  renderApp();
  expect(harness.canvasProps.workflowName).toBe('api.demo');
  await harness.canvasProps.onRunNode('saved');
  renderApp();
  findProps(harness.rendered, el => el.props?.label === 'text').onChange('hello');
  renderApp();
  const form = findProps(harness.rendered, el => el.props?.id === 'run-inputs');
  form.onSubmit({ target: {}, currentTarget: form, preventDefault() {} });
  await flush();
  expect(harness.calls.some(([op]) => op === 'run')).toBe(false);
  form.onSubmit({ target: form, currentTarget: form, preventDefault() {} });
  await flush();
  expect(harness.calls).toContainEqual(['run', 'saved', { text: 'hello' }, 'saved', 'v7']);
  followRecord({ id: 'r', node: 'saved', workflow: { doc: 'other' }, state: 'done' });
  findProps(harness.rendered, el => el.props?.children === 'Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps).toMatchObject({ workflowName: 'api.demo', readOnlyMode: 'plugin', workflow });
  expect(harness.canvasProps.onEdit).toBeUndefined();
});

it.each([{}, { text: 'text' }])('refreshes the catalog on a version conflict without retrying standalone inputs %j', async inputs => {
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, inputs, version: 'v1' };
    if (op === 'nodes') yield [{ name: 'saved', inputs, version: 'v2' }];
    if (op === 'run') throw Object.assign(new Error('Version mismatch'), { kind: 'conflict' });
  })();
  renderApp();
  await flush();
  harness.calls = [];
  await harness.canvasProps.onRunNode('saved');
  renderApp();
  if (inputs.text) {
    findProps(harness.rendered, el => el.props?.label === 'text').onChange('reviewed');
    renderApp();
    findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault() {} });
  }
  await flush();
  expect(harness.calls.filter(([op]) => op === 'run')).toEqual([['run', 'saved', inputs.text ? { text: 'reviewed' } : {}, 'saved', 'v1']]);
  expect(harness.calls).toContainEqual(['nodes']);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(hasErrorNotice(harness.rendered)).toBe(true);
});

it('passes live standalone bindings, paths and plugin actions to box fields', async () => {
  const plugin = { name: 'openai', source: 'starter:openai' };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'agent', inputs: { model: { kind: 'node' }, tools: { kind: 'list' } } };
  })();
  renderApp();
  harness.replyHandlers.find(([op]) => op === 'search')[1]([plugin]);
  await harness.canvasProps.onRunNode('agent');
  renderApp();
  const model = () => findProps(harness.rendered, el => el.props?.label === 'model');
  expect(model()).toMatchObject({ ownerName: 'agent', availablePlugins: [plugin], path: ['steps', 'run', 'in', 'model'],
    workflowDefinition: { steps: { run: { use: 'agent', in: {} } } } });
  expect(model().onAddPlugin).toBe(harness.canvasProps.onAddPlugin);
  const tools = [{ use: 'text.upper' }];
  findProps(harness.rendered, el => el.props?.label === 'tools').onChange(tools);
  renderApp();
  expect(model().workflowDefinition.steps.run.in).toEqual({ tools });
});

it.each(['navigate', 'run', 'showRun', 'open'])('ignores delayed workflow inspection after %s', async action => {
  const slow = Promise.withResolvers();
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield name === 'slow' ? slow.promise : { name, version: 'v1', workflow: { doc: 'newer' } };
    if (op === 'run') yield 'r';
  })();
  renderApp();
  await flush();
  const inspect = harness.canvasProps.onInspect('slow');
  if (action === 'navigate') findProps(harness.rendered, el => el.props?.children === 'Runs').onClick();
  if (action === 'run') await harness.canvasProps.onRunNode('saved');
  if (action === 'showRun') harness.canvasProps.onOpenRun('r');
  if (action === 'open') await harness.canvasProps.onOpen('saved');
  if (action === 'showRun' || action === 'open') slow.reject(new Error('obsolete inspection'));
  else slow.resolve({ name: 'slow', workflow: { doc: 'stale' } });
  await inspect;
  renderApp();
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  if (action === 'navigate') expect(harness.canvasProps).toBeNull();
  else if (action === 'open') expect(harness.canvasProps).toMatchObject({ workflowName: 'saved', workflow: { doc: 'newer' } });
  else expect(harness.replies).toContainEqual(['runs follow', 'r']);
});

it('discards cached and historical run values on rename, deletion or type change while keeping card-only edits', async () => {
  const inputs = { key: 'secret', removed: 'text', count: 'number', keep: 'text' };
  const workflow = { inputs, steps: { task: { use: 'noop' } } };
  const old = { key: 'old-secret', removed: 'gone', count: 7, keep: 'keep' };
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, version: 'v1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'saved', inputs: null }];
    if (op === 'runs show') yield { inputs: old };
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('saved');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  await toolbarInputs().onClick();
  await flush();
  const field = label => findProps(harness.rendered, el => el.props?.label === label);
  const edit = async change => {
    harness.canvasProps.onEdit(current => ({ ...current, ...change }));
    await flush();
  };
  field('keep').onChange('edited');
  field('key').onChange('new-secret');
  renderApp();
  await edit({ view: { cards: { inputs: [{ id: 'in2', ports: ['key'] }] } } });
  expect(field('key').value).toBe('new-secret');
  await edit({ inputs: { config: 'secret', removed: 'text', count: 'number', keep: 'text' } });
  expect(field('config').value).toBeUndefined();
  await edit({ inputs: { config: 'secret', count: 'text', keep: { type: 'text' } } });
  expect(field('count').value).toBeUndefined();
  await edit({ inputs });
  expect(field('keep').value).toBe('edited');
  for (const name of ['key', 'removed', 'count']) expect(field(name).value).toBeUndefined();
  const references = [{ path: ['steps', 'task', 'in', 'token'], from: ['inputs', 'key'] }];
  harness.canvasProps.onCheck({ document: content(workflow), report: { ...emptyReport, references } });
  renderApp();
  harness.canvasProps.onRunPart('task');
  await flush(12);
  expect(field('key').value).toBeUndefined();
  expect(harness.calls.some(([op]) => op === 'run part')).toBe(false);
});

it('uses the recorded pruned view when opening a full partial run', () => {
  const view = { cards: { inputs: [{ id: 'kept', ports: ['a'] }] } };
  renderApp();
  harness.canvasProps.onEdit({ view: { cards: { inputs: [...view.cards.inputs, { id: 'extra', ports: [] }] } } });
  renderApp();
  harness.canvasProps.onOpenRun('part');
  renderApp();
  followRecord({ id: 'part', step: 'a', node: 'saved', workflow: { view }, state: 'done' });
  expect(harness.canvasProps.workflow.view).toEqual(view);
});

it.each([false, true])('invalidates Canvas Add when Remove opens, even if already dismissed (%s)', async dismiss => {
  const inspection = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'plugins inspect') yield inspection.promise;
  })();
  renderApp();
  await flush();
  const pending = harness.canvasProps.onAddPlugin('slow');
  expect(harness.calls).toContainEqual(['plugins inspect', 'slow']);
  findProps(harness.rendered, el => el.props?.children === 'Plugins').onClick();
  renderApp();
  const plugins = findProps(harness.rendered, el => el.type === Plugins);
  const remove = vi.fn();
  plugins.ask('Remove plugin?', 'Remove the other plugin?', 'Remove plugin', remove);
  expect(plugins.canConfirm()).toBe(false);
  renderApp();
  if (dismiss) {
    findProps(harness.rendered, el => el.props?.label === 'Remove plugin?').onClose();
    expect(plugins.canConfirm()).toBe(true);
  }
  inspection.resolve({ name: 'slow', source: 'slow' });
  await pending;
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.label === 'Install plugin?')).toBeNull();
  expect(remove).not.toHaveBeenCalled();
  if (!dismiss) {
    findProps(harness.rendered, el => el.props?.children === 'Remove plugin').onClick();
    expect(remove).toHaveBeenCalledOnce();
    expect(plugins.canConfirm()).toBe(true);
  }
});

it.each(['run', 'run part'])('keeps the editor %s result when Inspect resolves before the run ID', async operation => {
  const inspection = Promise.withResolvers(), started = Promise.withResolvers();
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield inspection.promise;
    if (op === operation) yield started.promise;
  })();
  renderApp();
  await flush();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  const pending = harness.canvasProps.onInspect('slow');
  if (operation === 'run') findProps(harness.rendered, el => el.type === 'button' && el.props.className === 'primary').onClick();
  else harness.canvasProps.onRunPart('task');
  await flush();
  expect(harness.calls.filter(([op]) => op === operation)).toHaveLength(1);
  inspection.resolve({ name: 'slow', workflow: { doc: 'obsolete' } });
  await pending;
  renderApp();
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  started.resolve('run-id');
  await flush();
  expect(harness.replies).toContainEqual(['runs follow', 'run-id']);
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'run-id', step: operation === 'run part' ? 'task' : '' });
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
});

const toolbarInputs = () => findProps(harness.rendered, el => el.props?.className === 'quiet toolbar-inputs');
const toolbarRun = () => findProps(harness.rendered, el => el.type === 'button' && el.props.type === 'button' && el.props.className === 'primary');
const runForm = () => findProps(harness.rendered, el => el.props?.id === 'run-inputs');

it('keeps each run prompt beside Canvas with a separate key and restores the invoking control', async () => {
  const workflow = { inputs: { text: 'text' }, steps: { task: { use: 'upper' } } };
  const references = [{ path: ['steps', 'task', 'in', 'text'], from: ['inputs', 'text'] }];
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, inputs: workflow.inputs };
  })();
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: { ...emptyReport, references } });
  renderApp();
  const toolbar = { isConnected: true, focus: vi.fn(), scrollIntoView: vi.fn() };
  toolbarRun().ref.current = toolbar;
  const checkPrompt = key => {
    const stage = findProps(harness.rendered, el => el.props?.className === 'work-stage');
    expect(stage.children.find(el => el?.type === Canvas).props.runInputsOpen).toBe(true);
    expect(stage.children.find(el => el?.type === 'form' && el.props.id === 'run-inputs').key).toBe(key);
  };
  toolbarRun().onClick({ currentTarget: toolbar });
  await flush();
  checkPrompt('workflow:0');
  findProps(runForm().children, el => el.props?.children === 'Cancel').onClick();
  renderApp();
  expect(toolbar.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  expect(toolbar.focus).toHaveBeenCalledOnce();
  expect(harness.canvasProps.runInputsOpen).toBe(false);

  const inspector = { isConnected: true, focus: vi.fn() };
  harness.canvasProps.onRunPart('task', inspector);
  await flush();
  checkPrompt('part:task');
  harness.shortcuts.close({ target: { blur: vi.fn() } }, true);
  renderApp();
  expect(inspector.focus).toHaveBeenCalledOnce();
  expect(runForm()).toBeNull();

  const catalog = { isConnected: false, focus: vi.fn() };
  await harness.canvasProps.onRunNode('upper', catalog);
  renderApp();
  checkPrompt('node:upper');
  harness.shortcuts.close({}, false);
  expect(catalog.focus).not.toHaveBeenCalled();
  expect(toolbar.focus).toHaveBeenCalledTimes(2);
});

it('focuses once in rendered order after prefill and refocuses field and form errors', async () => {
  const inputs = { zero: 'number', off: 'bool', blank: 'text', later: 'text', first: 'text' };
  const workflow = { inputs, view: { cards: { inputs: [{ id: 'second', title: 'More', ports: ['later'] }] } } };
  const values = { zero: 0, off: false, blank: '' };
  let error = Object.assign(new Error('Run rejected'), { problems: [{ step: '', input: 'later', message: 'invalid' }] });
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, inputs, workflow, version: '1' };
    if (op === 'runs') yield [{ id: 'prior', node: 'w', inputs: null }];
    if (op === 'runs show') yield { inputs: values };
    if (op === 'run') throw error;
  })();
  const controls = Object.fromEntries(Object.keys(inputs).map(key => [key, { focus: vi.fn(), scrollIntoView: vi.fn() }]));
  const problem = { focus: vi.fn() };
  document.getElementById = id => id === 'run-inputs' && {
    querySelectorAll: () => Object.keys(inputs).map(key => ({ getAttribute: () => key, querySelector: () => controls[key] })),
    querySelector: selector => selector === '.problem' && problem,
  };
  harness.submit = { focus: vi.fn() };
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  toolbarRun().onClick();
  await flush(12);
  expect(controls.first.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(controls.first.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  for (const label of ['first', 'later']) findProps(runForm().children, el => el.props?.label === label).onChange('value');
  await flush();
  expect(controls.first.focus).toHaveBeenCalledOnce();
  expect(controls.later.focus).not.toHaveBeenCalled();
  expect(harness.submit.focus).not.toHaveBeenCalled();
  runForm().onSubmit({ preventDefault() {} });
  await flush();
  expect(controls.later.focus).toHaveBeenCalledOnce();
  error = new Error('input "later": invalid');
  runForm().onSubmit({ preventDefault() {} });
  await flush();
  expect(problem.focus).toHaveBeenCalledOnce();
  expect(findProps(runForm().children, el => el.props?.className === 'problem').tabIndex).toBe(-1);

  Object.assign(values, { first: 'ok', later: 'ok' });
  await harness.canvasProps.onRunNode('w');
  await flush();
  expect(harness.submit.focus).toHaveBeenCalledOnce();
});

it('commits before Enter submission and reserves plain Enter in JSON and picker controls', async () => {
  const workflow = { inputs: { value: 'any' } };
  const calls = [];
  const form = { requestSubmit: () => calls.push('submit') };
  harness.submit = { form };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  const invoker = { isConnected: true, focus: vi.fn() };
  document.activeElement = invoker;
  harness.shortcuts.run({});
  await flush();
  const target = { tagName: 'INPUT', closest: selector => selector.includes('#run-inputs'), blur: () => calls.push('commit') };
  document.activeElement = target;
  const event = { key: 'Enter', currentTarget: form, target, preventDefault: vi.fn() };
  for (const override of [{ repeat: true }, { shiftKey: true }, { altKey: true }]) {
    const preventDefault = vi.fn();
    runForm().onKeyDown({ ...event, ...override, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
  for (const override of [{ defaultPrevented: true }, { nativeEvent: { isComposing: true } }, { target: { tagName: 'INPUT', closest: () => true } }]) {
    runForm().onKeyDown({ ...event, ...override });
  }
  expect(calls).toEqual([]);
  runForm().onKeyDown(event);
  expect(calls).toEqual(['commit', 'submit']);
  runForm().onKeyDown({ ...event, ctrlKey: true, shiftKey: false });
  expect(calls).toEqual(['commit', 'submit', 'commit', 'submit']);
  target.tagName = 'TEXTAREA';
  runForm().onKeyDown(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  harness.shortcuts.run({ repeat: true });
  harness.shortcuts.run({ ctrlKey: true });
  expect(calls).toEqual(['commit', 'submit', 'commit', 'submit', 'commit', 'submit']);
  harness.shortcuts.close(event, true);
  expect(invoker.focus).toHaveBeenCalledOnce();
});

it.each([['.box-picker', '.box-picker-trigger'], ['.kv-editor', '.kv-add']])('reports hidden required %s validation on the visible trigger', async (container, control) => {
  const form = { setAttribute: vi.fn(), removeAttribute: vi.fn() };
  harness.submit = { form };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'agent', inputs: { tool: 'node' } };
  })();
  renderApp();
  await harness.canvasProps.onRunNode('agent');
  renderApp();
  const trigger = { focus: vi.fn(), scrollIntoView: vi.fn() };
  const invalid = { matches: selector => selector === '.sr-required', closest: selector => selector === '#run-inputs' ? form
    : selector === container ? { querySelector: name => name === control ? trigger : null } : null, reportValidity: vi.fn() };
  document.querySelector = selector => selector === '#run-inputs :invalid' && invalid;
  runForm().onSubmit({ preventDefault() {} });
  expect(form.setAttribute).toHaveBeenCalledWith('data-validated', 'true');
  expect(trigger.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  expect(trigger.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(invalid.reportValidity).toHaveBeenCalledOnce();
  expect(harness.calls.some(([op]) => op === 'run')).toBe(false);
  form.removeAttribute.mockClear();
  findProps(runForm().children, el => el.props?.label === 'tool').onChange({ use: 'upper' });
  renderApp();
  expect(form.removeAttribute).toHaveBeenCalledWith('data-validated');
});

it.each(['Escape', 'edit', 'navigate'])('ignores obsolete run input lookups after %s', async action => {
  const workflow = { inputs: { x: 'text' } };
  const lookup = Promise.withResolvers();
  let waiting = false;
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'w', version: '1', workflow };
    if (op === 'runs') yield waiting ? lookup.promise : [];
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  waiting = true;
  const invoker = { isConnected: true, focus: vi.fn() };
  toolbarRun().onClick({ currentTarget: invoker });
  await flush();
  expect(toolbarRun().disabled).toBe(true);
  if (action === 'Escape') {
    harness.shortcuts.close({}, false);
    renderApp();
    expect(invoker.focus).toHaveBeenCalledOnce();
    expect(toolbarRun().disabled).toBe(false);
  } else if (action === 'edit') harness.canvasProps.onEdit({ ...workflow, doc: 'changed' });
  else findProps(harness.rendered, el => el.props?.children === 'Runs').onClick();
  renderApp();
  if (action === 'edit') lookup.resolve([{ node: 'w', id: 'ignored' }]);
  else lookup.reject(new Error('obsolete'));
  await flush();
  expect(runForm()).toBeNull();
  expect(hasErrorNotice(harness.rendered)).toBe(false);
});

it('shows fresh problem counts and dispatches repeatable jumps to the first problem', () => {
  const workflow = { steps: { task: { use: 'upper' } } };
  const problem = { step: '(inline)/task', input: 'text', message: 'missing' };
  const pill = () => findProps(harness.rendered, el => el.props?.className === 'quiet toolbar-problems');
  const check = (problems, revision = '') => {
    harness.canvasProps.onCheck({ document: content(workflow), revision, report: { ...emptyReport, problems } });
    renderApp();
  };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  check([problem], 'old');
  expect(pill()).toBeNull();
  check([problem]);
  expect(pill().children.join('')).toBe('1 problem');
  pill().onClick();
  renderApp();
  expect(harness.canvasProps.focusRequest).toEqual({ id: 1, nodeId: handle(['steps', 'task']), field: ['steps', 'task', 'in', 'text'] });
  check([problem, problem]);
  expect(pill().children.join('')).toBe('2 problems');
  pill().onClick();
  renderApp();
  expect(harness.canvasProps.focusRequest.id).toBe(2);
  harness.canvasProps.onEdit({ ...workflow, doc: 'changed' });
  renderApp();
  expect(pill()).toBeNull();
});

it.each(['capture', 'shortcut'])('cancels a launch queued behind a check on Escape via %s', async path => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const invoker = { isConnected: true, focus: vi.fn() };
  window.addEventListener = vi.fn();
  renderApp();
  harness.canvasProps.onEdit(workflow);
  renderApp();
  if (path === 'capture') toolbarRun().onClick({ currentTarget: invoker });
  else harness.canvasProps.onRunPart('task', invoker);
  renderApp();
  const event = { key: 'Escape', preventDefault: vi.fn() };
  if (path === 'capture') {
    const [, cancel] = window.addEventListener.mock.calls.find(([key, , capture]) => key === 'keydown' && capture);
    cancel(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  } else harness.shortcuts.close(event, false);
  expect(invoker.focus).toHaveBeenCalledOnce();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  await flush();
  expect(harness.calls.some(([op]) => op === 'run' || op === 'run part')).toBe(false);
  expect(runForm()).toBeNull();
});

it.each(['search', 'inspector'])('does not redirect focus from %s when a delayed prompt opens', async destination => {
  const node = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield node.promise;
  })();
  harness.submit = { form: {}, focus: vi.fn() };
  renderApp();
  const invoker = { isConnected: true };
  document.activeElement = invoker;
  const opening = harness.canvasProps.onRunNode('slow', invoker);
  document.activeElement = { tagName: 'INPUT' };
  node.resolve({ name: 'slow', inputs: { value: { optional: true } } });
  await opening;
  // The inspector becomes inert and loses focus before App's effect runs.
  if (destination === 'inspector') document.activeElement = document.body = {};
  await flush();
  expect(runForm()).toBeTruthy();
  expect(harness.submit.focus).not.toHaveBeenCalled();
});

it('shows delayed run errors without taking focus from Nodes search', async () => {
  const started = Promise.withResolvers();
  const workflow = { inputs: { msg: 'text' } };
  const field = { focus: vi.fn() };
  harness.submit = { form: { querySelectorAll: () => [{ getAttribute: () => 'msg', querySelector: () => field }] } };
  harness.callImpl = op => (async function* () {
    if (op === 'run') yield started.promise;
  })();
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  toolbarRun().onClick();
  await flush();
  expect(field.focus).toHaveBeenCalledOnce();
  runForm().onSubmit({ preventDefault() {} });
  await flush();
  document.activeElement = { tagName: 'INPUT', closest: () => null };
  started.reject(new Error('input "msg": invalid'));
  await flush();
  expect(findProps(runForm().children, el => el.props?.className === 'problem')).toBeTruthy();
  expect(field.focus).toHaveBeenCalledOnce();
});

it.each(['full', 'partial', 'same render'])('drops a queued %s launch when a new inspector draft precedes the check', async mode => {
  const workflow = { steps: { source: { use: 'noop' }, task: { use: 'noop', after: ['source'] } } };
  const invoker = { isConnected: true, focus: vi.fn() };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  renderApp();
  if (mode === 'partial') harness.canvasProps.onRunPart('task', invoker);
  else toolbarRun().onClick({ currentTarget: invoker });
  if (mode !== 'same render') renderApp();
  harness.canvasProps.onDraftChange('edit', { rootStep: 'source', text: 'changed', detached: false });
  // A cancelled request must stay cancelled even if the draft clears before the check.
  if (mode !== 'same render') harness.canvasProps.onDraftChange('edit', null);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  await flush();
  expect(harness.calls.some(([op]) => op === 'run' || op === 'run part')).toBe(false);
  expect(runForm()).toBeNull();
  expect(invoker.focus).not.toHaveBeenCalled();
});

it.each([
  ['full', { rootStep: 'other' }, true],
  ['partial', { rootInput: 'msg' }, true],
  ['partial', { rootStep: 'other' }, false],
  ['partial', { rootOutput: 'out' }, false],
  ['standalone', { rootStep: 'task' }, false],
])('scopes a pending %s history lookup to relevant drafts (%o)', async (mode, draft, cancelled) => {
  const workflow = { inputs: { msg: 'text' }, steps: { task: { use: 'upper' }, other: { use: 'noop' } } };
  const references = [{ path: ['steps', 'task', 'in', 'text'], from: ['inputs', 'msg'] }];
  const history = Promise.withResolvers();
  let waiting = false;
  harness.callImpl = (op, name) => (async function* () {
    if (op === 'show') yield { name, version: '1', workflow, inputs: workflow.inputs };
    if (op === 'runs') yield waiting ? history.promise : [];
    if (op === 'runs show') yield { inputs: { msg: 'prior' } };
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('saved');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: { ...emptyReport, references } });
  renderApp();
  waiting = true;
  const invoker = { isConnected: true, focus: vi.fn() };
  if (mode === 'partial') harness.canvasProps.onRunPart('task', invoker);
  else if (mode === 'standalone') harness.canvasProps.onRunNode('upper', invoker);
  else toolbarRun().onClick({ currentTarget: invoker });
  await flush();
  expect(toolbarRun().disabled).toBe(true);
  harness.canvasProps.onDraftChange('edit', { ...draft, text: 'new', detached: false });
  renderApp();
  expect(toolbarRun().disabled).toBe(!cancelled);
  history.resolve([{ node: mode === 'standalone' ? 'upper' : 'saved', id: 'prior' }]);
  await flush(12);
  expect(harness.calls.some(([op]) => op === 'runs show')).toBe(!cancelled);
  expect(hasRunInputsForm(harness.rendered)).toBe(!cancelled);
  expect(harness.canvasProps.drafts.edit.text).toBe('new');
  expect(invoker.focus).not.toHaveBeenCalled();
  expect(harness.calls.some(([op]) => op === 'run' || op === 'run part')).toBe(false);
});

it.each(['drawer', 'body', 'elsewhere'])('transfers focus to Back to editing after standalone launch from drawer or body (%s)', async location => {
  const started = Promise.withResolvers();
  harness.backButton = { focus: vi.fn() };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'upper', inputs: { text: 'text' } };
    if (op === 'run') yield started.promise;
  })();
  renderApp();
  await harness.canvasProps.onRunNode('upper');
  await flush();
  runForm().onSubmit({ preventDefault() {} });
  await flush();
  document.body = {};
  document.activeElement = location === 'body' ? document.body : { closest: selector => location === 'drawer' && selector === '#run-inputs' };
  started.resolve('finished');
  await flush();
  expect(runForm()).toBeNull();
  expect(harness.backButton.focus).toHaveBeenCalledTimes(location === 'elsewhere' ? 0 : 1);
});

it('covers the narrow canvas only while inputs are open and reveals the report for an unresolved problem', async () => {
  const viewport = { matches: true, addEventListener: vi.fn() };
  window.matchMedia = () => viewport;
  const workflow = { inputs: { value: 'text' } };
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  const invoker = { isConnected: true, focus: vi.fn() };
  toolbarRun().onClick({ currentTarget: invoker });
  await flush();
  expect(harness.canvasProps.canvasCovered).toBe(true);
  expect(findProps(runForm().children, el => el.props?.['aria-label'] === 'Cancel')).toBeNull();
  const [, resize] = viewport.addEventListener.mock.calls[0];
  resize({ matches: false });
  renderApp();
  expect(harness.canvasProps.canvasCovered).toBe(false);
  resize({ matches: true });
  const problems = [{ step: '(inline)/missing', input: 'use', message: 'unknown step' }];
  harness.canvasProps.onCheck({ document: content(workflow), report: { ...emptyReport, problems } });
  renderApp();
  findProps(harness.rendered, el => el.props?.className === 'quiet toolbar-problems').onClick();
  renderApp();
  expect(runForm()).toBeNull();
  expect(harness.canvasProps.canvasCovered).toBe(false);
  expect(harness.canvasProps.focusRequest).toEqual({ id: 1, showReport: true });
  expect(invoker.focus).not.toHaveBeenCalled();
});

const button = label => findProps(harness.rendered, el => el.type === 'button' && el.props.children === label);
const screenProps = type => findProps(harness.rendered, el => el.type === type);
const runField = name => findProps(runForm()?.children, el => el.props?.label === name);

it('dismisses the Guide from its icon-only close button and resets the toolbar toggle', () => {
  renderApp();
  button('Guide').onClick();
  renderApp();
  expect(button('Guide')['aria-expanded']).toBe(true);
  const guide = Guide(screenProps(Guide));
  const close = findProps(guide, el => el.type === 'button' && el.props['aria-label'] === 'Close guide');
  expect(close.children).toMatchObject({ type: Icon, props: { name: 'close' } });
  close.onClick();
  renderApp();
  expect(screenProps(Guide)).toBeNull();
  expect(button('Guide')['aria-expanded']).toBe(false);
});

async function openSaved(workflow, report = emptyReport) {
  renderApp();
  await flush(8);
  await harness.canvasProps.onOpen('saved');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report });
  renderApp();
  harness.calls = [];
}

it('runs defaults immediately on the editable canvas and keeps following through Stop and nested inspection', async () => {
  const workflow = { inputs: { n: { default: 0 }, flag: { default: false }, message: { optional: true } }, steps: { task: { use: 'box' } } };
  const stopped = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run') yield 'live';
    if (op === 'runs stop') yield stopped.promise;
  })();
  await openSaved(workflow);
  harness.shortcuts.run({});
  await flush(8);
  expect(harness.calls).toEqual([['run', 'saved', {}, 'saved', '1']]);
  expect(runForm()).toBeNull();
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'live', step: '', snapshot: content(workflow) });
  expect(harness.canvasProps.onEdit).toBeTypeOf('function');
  const child = { node: 'inner', state: 'done' };
  const record = { id: 'live', node: 'saved', workflow, steps: { task: { node: 'box', steps: { call: child } } } };
  followRecord({ ...record, state: 'waiting' });
  const stop = button('Stop').onClick();
  renderApp();
  expect(harness.canvasProps.stoppingLiveRun).toBe(true);
  harness.canvasProps.onStopLiveRun();
  expect(harness.calls.filter(([op]) => op === 'runs stop')).toEqual([['runs stop', 'live']]);
  stopped.resolve();
  await stop;
  harness.replies = [];
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', 'live']);
  followRecord({ ...record, state: 'stopped', finished: 'now' });
  expect(button('Stop')).toBeNull();
  expect(button('Open full run')).toBeTruthy();
  const { livePickRef, editorSelectionRef } = harness.canvasProps;
  livePickRef.current = { runId: 'live', picked: true, revealed: true };
  editorSelectionRef.current = [handle(['steps', 'task'])];
  harness.canvasProps.onOpenRun('live', ['task', 'call']);
  renderApp();
  expect(harness.canvasProps.record).toEqual(child);
  expect(harness.canvasProps.livePickRef).toBe(livePickRef);
  expect(harness.canvasProps.editorSelectionRef).toBe(editorSelectionRef);
  expect(harness.canvasProps.onEdit).toBeUndefined();
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun.record.state).toBe('stopped');
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expect(harness.canvasProps.livePickRef.current.picked).toBe(true);
  expect(harness.canvasProps.editorSelectionRef.current).toEqual([handle(['steps', 'task'])]);
  button('New').onClick();
  renderApp();
  expect(harness.canvasProps.editorSelectionRef.current).toEqual([]);
});

it.each(['running', 'waiting', 'before first update'])('tracks the %s re-run on Back to editing and keeps Stop available', async state => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const started = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run') yield 'first';
    if (op === 'runs again') yield started.promise;
  })();
  await openSaved(workflow);
  toolbarRun().onClick();
  await flush(8);
  const first = { id: 'first', node: 'saved', workflow, state: 'done', finished: 'now' };
  if (state === 'running') followRecord(first);
  button('Open full run').onClick();
  renderApp();
  if (state !== 'running') followRecord(first);
  const again = button('Run again').onClick();
  renderApp();
  expect(button('Back to editing').disabled).toBe(true);
  button('Back to editing').onClick();
  harness.shortcuts.close({}, false);
  renderApp();
  expect(harness.canvasProps.record.id).toBe('first');
  started.resolve('second');
  await again;
  renderApp();
  expect(button('Back to editing').disabled).toBe(false);
  const second = state === 'before first update' ? null : { id: 'second', node: 'saved', workflow, state };
  if (second) followRecord(second);
  harness.replies = [];
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'second', record: second, provisional: !second, snapshot: second ? content(workflow) : '' });
  expect(harness.replies).toContainEqual(['runs follow', 'second']);
  expect(toolbarRun().disabled).toBe(true);
  await button('Stop').onClick();
  expect(harness.calls.at(-1)).toEqual(['runs stop', 'second']);
});

it.each([
  ['Run again', undefined], ['Run from here', undefined], ['Run again', 'not_found'], ['Run again', 'corrupt'],
])('keeps an accepted %s on Back unless its first follow confirms permanent failure (%s)', async (action, kind) => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = (op, run, step, start) => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run') yield 'first';
    if (op === 'runs again') yield 'second';
    if (op === 'runs from') yield start ? 'second' : { source: { run, step }, workflow };
  })();
  await openSaved(workflow);
  toolbarRun().onClick();
  await flush(8);
  followRecord({ id: 'first', node: 'saved', workflow, state: 'done', finished: 'now' });
  button('Open full run').onClick();
  renderApp();
  if (action === 'Run from here') {
    await harness.canvasProps.onFrom('task');
    renderApp();
    await button('Start run').onClick();
  } else await button('Run again').onClick();
  renderApp();
  const failFollow = () => harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2];
  failFollow()(kind ? 'Unavailable' : 'Connection lost', { kind });
  renderApp();
  harness.replies = [];
  button(kind === 'not_found' ? 'Back to Runs' : 'Back to editing').onClick();
  renderApp();
  if (kind === 'not_found') {
    button('Canvas').onClick();
    renderApp();
  }
  if (kind) {
    expect(harness.canvasProps.stepRun.id).toBe('first');
    expect(harness.replies).not.toContainEqual(['runs follow', 'second']);
    expect(button('Stop')).toBeNull();
    expect(toolbarRun().disabled).toBe(false);
    return;
  }
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'second', provisional: true, record: null });
  expect(harness.replies).toContainEqual(['runs follow', 'second']);
  failFollow()('Connection lost');
  renderApp();
  harness.replies = [];
  button('Retry follow').onClick();
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', 'second']);
  expect(toolbarRun().disabled).toBe(true);
  expect(harness.canvasProps.runningPart).toBe(true);
  await button('Stop').onClick();
  expect(harness.calls.at(-1)).toEqual(['runs stop', 'second']);
});

it.each(['pending', 'failed'])('leaves the editor unlocked when Back to run has a %s historical lookup', async status => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const node = { name: 'saved', version: '1', workflow };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [node];
    if (op === 'show') yield node;
  })();
  renderApp();
  await flush(10);
  button('Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('past');
  renderApp();
  followRecord({ id: 'past', node: 'saved', workflow, state: 'done', finished: 'now' });
  await button('Open in editor').onClick();
  await flush();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  const previous = harness.canvasProps.stepRun;
  button('Back to run').onClick();
  renderApp();
  if (status === 'failed') {
    harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2]('Connection lost', new Error('Connection lost'));
    renderApp();
  }
  harness.replies = [];
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun).toBe(previous);
  expect(harness.replies).not.toContainEqual(['runs follow', 'past']);
  expect(button('Stop')).toBeNull();
  expect(toolbarRun().disabled).toBe(false);
  expect(harness.canvasProps.runningPart).toBe(false);
});

it('recovers the partial target and recorded snapshot on the first update after an early Back', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const edited = { steps: { task: { use: 'upper' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run part') yield 'first';
    if (op === 'runs again') yield 'second';
  })();
  await openSaved(workflow);
  harness.canvasProps.onRunPart('task');
  await flush(8);
  followRecord({ id: 'first', node: 'saved', step: 'task', workflow, state: 'done', finished: 'now' });
  harness.canvasProps.onEdit(edited);
  renderApp();
  button('Open full run').onClick();
  renderApp();
  await button('Run again').onClick();
  renderApp();
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({ id: 'second', step: '', snapshot: '', provisional: true });
  followRecord({ id: 'second', node: 'saved', step: 'task', workflow, state: 'running' });
  expect(harness.canvasProps.stepRun).toMatchObject({ step: 'task', snapshot: content(workflow), provisional: false });
  expect(harness.canvasProps.workflow).toEqual(edited);
  followRecord({ id: 'second', node: 'saved', state: 'done', finished: 'now' });
  expect(harness.canvasProps.stepRun).toMatchObject({ step: 'task', snapshot: content(workflow) });
});

it.each([['Runs', 'run'], ['When', 'run part']])('keeps a dispatched launch while inspecting a historical record from %s', async (screen, operation) => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const started = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === operation) yield started.promise;
  })();
  await openSaved(workflow);
  if (operation === 'run') toolbarRun().onClick();
  else harness.canvasProps.onRunPart('task');
  await flush();
  expect(harness.calls[0][0]).toBe(operation);
  button(screen).onClick();
  renderApp();
  screenProps(screen === 'Runs' ? Runs : When).showRun('older');
  renderApp();
  followRecord({ id: 'older', node: 'saved', state: 'done', workflow });
  started.resolve('active');
  await flush(8);
  expect(harness.canvasProps.record.id).toBe('older');
  button('Back to ' + screen).onClick();
  renderApp();
  harness.replies = [];
  button('Canvas').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({
    id: 'active', step: operation === 'run' ? '' : 'task', snapshot: content(workflow), record: null,
  });
  expect(harness.replies).toContainEqual(['runs follow', 'active']);
  expect(toolbarRun().disabled).toBe(true);
  await button('Stop').onClick();
  expect(harness.calls.at(-1)).toEqual(['runs stop', 'active']);
});

it('keeps following a dismissed run and prevents overlapping launches until it stops', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run') yield 'live';
    if (op === 'run part') yield 'next';
  })();
  await openSaved(workflow);
  toolbarRun().onClick();
  await flush(8);
  const followFailure = () => harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2];
  const fail = followFailure();
  fail('Connection lost');
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({ followError: 'Connection lost', error: '' });
  harness.canvasProps.onRetryFollow();
  renderApp();
  expect(followFailure()).not.toBe(fail);
  expect(harness.canvasProps.stepRun.followError).toBe('');
  harness.canvasProps.onDismissStepRun();
  harness.replies = [];
  renderApp();
  expect(harness.canvasProps.stepRun).toBeUndefined();
  expect(harness.replies).toContainEqual(['runs follow', 'live']);
  expect(toolbarRun().disabled).toBe(true);
  expect(toolbarRun().title).toContain('Stop the current run first');
  expect(harness.canvasProps.runningPart).toBe(true);
  expect(harness.canvasProps.runPartTitle).toBe('Stop the current run first');
  toolbarRun().onClick();
  harness.canvasProps.onRunPart('task');
  await flush();
  expect(harness.calls).toEqual([['run', 'saved', {}, 'saved', '1']]);
  followRecord({ id: 'live', state: 'waiting' });
  button('Show result').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun.record.state).toBe('waiting');
  harness.canvasProps.onDismissStepRun();
  renderApp();
  await button('Stop').onClick();
  expect(harness.calls.at(-1)).toEqual(['runs stop', 'live']);
  expect(toolbarRun().disabled).toBe(true);
  followRecord({ id: 'live', state: 'stopped', finished: 'now' });
  expect(button('Stop')).toBeNull();
  expect(toolbarRun().disabled).toBe(false);
  harness.canvasProps.onRunPart('task');
  await flush(8);
  expect(harness.canvasProps.stepRun.id).toBe('next');
});

it('checks an empty required secret for Run but allows Save and Manage secrets', async () => {
  const workflow = { inputs: { key: 'secret' } };
  harness.callImpl = op => (async function* () {
    if (op === 'show' || op === 'save') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield [];
  })();
  await openSaved(workflow);
  await toolbarInputs().onClick();
  renderApp();
  expect(runField('key').required).toBe(true);
  const reportValidity = vi.fn();
  document.querySelector = selector => selector === '#run-inputs :invalid' ? { reportValidity } : null;
  toolbarRun().onClick();
  await flush();
  expect(reportValidity).toHaveBeenCalledOnce();
  expect(harness.calls).toEqual([['runs']]);
  button('Save').onClick();
  await flush(8);
  expect(harness.calls).toContainEqual(['save', 'saved', '1', workflow]);
  runField('key').onManageSecrets();
  renderApp();
  expect(screenProps(Secrets)).toBeTruthy();
  expect(reportValidity).toHaveBeenCalledOnce();
});

it('refreshes the catalog on a saved partial run conflict and retains the step error', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run part') throw Object.assign(new Error('Version mismatch'), { kind: 'conflict' });
    if (op === 'nodes') yield [];
  })();
  await openSaved(workflow);
  harness.canvasProps.onRunPart('task');
  await flush(8);
  expect(harness.calls).toEqual([['run part', 'saved', 'task', {}, 'saved', '1'], ['nodes']]);
  expect(harness.canvasProps.stepRun).toMatchObject({ step: 'task', error: 'Version mismatch' });
  expect(runForm()).toBeNull();
});

it.each(['', 'saved/task'])('reopens partial inputs only for workflow input problems (step %j)', async step => {
  const workflow = { inputs: { msg: { type: 'text', default: 'hello' } }, steps: { task: { use: 'upper' } } };
  const references = [{ path: ['steps', 'task', 'in', 'text'], from: ['inputs', 'msg'] }];
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run part') throw Object.assign(new Error('Cannot run'), {
      problems: [{ step, input: 'msg', message: 'Invalid text' }],
    });
  })();
  await openSaved(workflow, { ...emptyReport, references });
  harness.canvasProps.onRunPart('task');
  await flush();
  if (step) {
    expect(runForm()).toBeNull();
    expect(harness.canvasProps.stepRun.error).toBe('Cannot run');
  } else {
    const field = findProps(runForm().children, el => el.props?.['data-input'] === 'msg');
    expect(findProps(field.children, el => el.props?.className === 'problem').children[0]).toBe('input "msg": Invalid text');
  }
});

it.each(['not_found', undefined])('only defaults to empty inputs when the matching history record was removed (%s)', async kind => {
  const workflow = { inputs: { msg: 'text' } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'saved' }];
    if (op === 'runs show') throw Object.assign(new Error(kind ? 'Gone' : 'run "prior" not found'), { kind });
  })();
  await openSaved(workflow);
  await toolbarInputs().onClick();
  renderApp();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior']]);
  expect(hasErrorNotice(harness.rendered)).toBe(!kind);
  if (kind) expect(runField('msg').value).toBeUndefined();
  else {
    expect(runForm()).toBeNull();
    expect(findProps(harness.rendered, el => el.props?.className === 'notice problem').children[0].props.children).toContain('run "prior" not found');
  }
});

it.each(['reply', 'error'])('ignores a delayed runs show %s after cancelling prefill', async result => {
  const workflow = { inputs: { msg: 'text' } };
  const lookup = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'saved' }];
    if (op === 'runs show') yield lookup.promise;
  })();
  await openSaved(workflow);
  const pending = toolbarInputs().onClick();
  await flush(8);
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior']]);
  harness.shortcuts.close({}, false);
  renderApp();
  if (result === 'reply') lookup.resolve({ inputs: { msg: 'stale' } });
  else lookup.reject(new Error('Obsolete lookup'));
  await pending;
  renderApp();
  expect(runForm()).toBeNull();
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  expect(toolbarRun().disabled).toBe(false);
});

it('opens Inputs without running, preserves edits and explicit clears, and prefills once per workflow', async () => {
  const workflow = { inputs: { msg: 'text', count: 'number' } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'saved', inputs: null }];
    if (op === 'runs show') yield { inputs: { msg: 'old', count: 3 } };
    if (op === 'run') yield 'id';
  })();
  await openSaved(workflow);
  expect(toolbarInputs().children.join('')).toBe('Inputs (2)');
  await toolbarInputs().onClick();
  renderApp();
  expect(runField('msg').value).toBe('old');
  runField('msg').onChange('');
  runField('count').onChange(undefined);
  renderApp();
  toolbarInputs().onClick();
  renderApp();
  expect(runForm()).toBeNull();
  toolbarRun().onClick();
  await flush();
  expect(runField('msg').value).toBe('');
  expect(runField('count').value).toBeUndefined();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior']]);
  runField('count').onChange(0);
  renderApp();
  toolbarInputs().onClick();
  renderApp();
  toolbarRun().onClick();
  await flush();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior'], ['run', 'saved', { msg: '', count: 0 }, 'saved', '1']]);
});

it('shows saved manual history for confirmation and focuses Start run after merging partial edits', async () => {
  const workflow = { inputs: { msg: 'text', flag: 'bool' }, steps: { task: { use: 'upper' } } };
  const references = [{ path: ['steps', 'task', 'in', 'text'], from: ['inputs', 'msg'] }];
  const excluded = [{ trigger: 'timer' }, { unsaved: true }, { step: 'task' }, { node: 'other' }, { state: 'corrupt' }]
    .map(row => ({ id: 'ignored', node: 'saved', inputs: null, ...row }));
  const history = Promise.withResolvers();
  let delay = false;
  harness.callImpl = (op, id) => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield delay ? history.promise : [...excluded, { node: 'saved', id: 'prior' }];
    if (op === 'runs show') yield { inputs: id === 'prior' ? { msg: 'initial', flag: true } : { msg: 'historic', flag: false, removed: 1 } };
    if (op === 'run') yield 'full';
  })();
  await openSaved(workflow, { ...emptyReport, references });
  harness.canvasProps.onRunPart('task');
  await flush(12);
  expect(runField('msg').value).toBe('initial');
  expect(runField('flag')).toBeNull();
  runField('msg').onChange('edited');
  renderApp();
  button('Cancel').onClick();
  renderApp();
  delay = true;
  toolbarRun().onClick();
  await flush();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior'], ['runs']]);
  harness.submit = { form: {}, focus: vi.fn() };
  history.resolve([...excluded, { node: 'saved', id: 'newer' }]);
  await flush(10);
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior'], ['runs'], ['runs show', 'newer']]);
  expect(runField('msg').value).toBe('edited');
  expect(runField('flag').value).toBe(false);
  expect(harness.submit.focus).toHaveBeenCalledOnce();
  runForm().onSubmit({ preventDefault() {} });
  await flush(12);
  expect(harness.calls.filter(([op]) => op === 'run')).toEqual([['run', 'saved', { msg: 'edited', flag: false }, 'saved', '1']]);
  expect(runForm()).toBeNull();
  expect(harness.canvasProps.stepRun.id).toBe('full');
});

it.each(['draft', 'commit'])('validates partial JSON on toolbar Run and cancels delayed prefill on a drawer %s', async edit => {
  const workflow = { inputs: { data: 'object', extra: 'text' }, steps: { task: { use: 'noop' } } };
  const references = [{ path: ['steps', 'task', 'in', 'data'], from: ['inputs', 'data'] }];
  const history = Promise.withResolvers();
  let delay = false;
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield delay ? history.promise : [{ id: 'prior', node: 'saved', inputs: null }];
    if (op === 'runs show') yield { inputs: { data: {} } };
  })();
  await openSaved(workflow, { ...emptyReport, references });
  harness.canvasProps.onRunPart('task');
  await flush(12);
  expect(runField('data').value).toEqual({});
  const reportValidity = vi.fn(() => false);
  document.querySelector = selector => selector === '#run-inputs :invalid' ? { reportValidity } : null;
  toolbarRun().onClick();
  await flush();
  expect(reportValidity).toHaveBeenCalledOnce();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior']]);
  document.querySelector = () => null;
  delay = true;
  toolbarRun().onClick();
  await flush();
  expect(toolbarRun().disabled).toBe(true);
  if (edit === 'draft') findProps(runForm().children, el => el.props?.className === 'run-fields').onInputCapture();
  else runField('data').onChange({ changed: true });
  renderApp();
  expect(toolbarRun().disabled).toBe(false);
  history.resolve([{ node: 'saved', id: 'ignored' }]);
  await flush(10);
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior'], ['runs']]);
  expect(runField('data').value).toEqual(edit === 'draft' ? {} : { changed: true });
  expect(runField('extra')).toBeNull();
});

it('never restores an explicitly cleared partial value from full history', async () => {
  const workflow = { inputs: { msg: 'text' }, steps: { task: { use: 'upper' } } };
  const references = [{ path: ['steps', 'task', 'in', 'text'], from: ['inputs', 'msg'] }];
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'runs') yield [{ id: 'prior', node: 'saved', inputs: null }];
    if (op === 'runs show') yield { inputs: { msg: 'historical' } };
  })();
  await openSaved(workflow, { ...emptyReport, references });
  harness.canvasProps.onRunPart('task');
  await flush(12);
  runField('msg').onChange(undefined);
  renderApp();
  toolbarRun().onClick();
  await flush(12);
  expect(runField('msg').value).toBeUndefined();
  expect(harness.calls).toEqual([['runs'], ['runs show', 'prior'], ['runs'], ['runs show', 'prior']]);
});

it('retains the partial target and full editor snapshot across Open full run and Back', async () => {
  const workflow = { steps: { task: { use: 'noop' }, other: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'run part') yield 'part';
  })();
  renderApp();
  harness.canvasProps.onEdit(workflow);
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  harness.canvasProps.onRunPart('task');
  await flush(8);
  followRecord({ id: 'part', node: 'saved', step: 'task', state: 'done', finished: 'now', workflow: { steps: { task: workflow.steps.task } } });
  button('Open full run').onClick();
  renderApp();
  expect(harness.canvasProps.record.id).toBe('part');
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({ step: 'task', snapshot: content(workflow) });
  expect(harness.canvasProps.workflow).toEqual(workflow);
});

it.each(['live', 'seeded'])('retires a removed %s run without leaving Run locked', async view => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'show') yield { name: 'saved', version: '1', workflow };
    if (op === 'run') yield 'live';
  })();
  await openSaved(workflow);
  toolbarRun().onClick();
  await flush(8);
  followRecord({ id: 'live', node: 'saved', workflow, state: 'waiting' });
  const openFull = button('Open full run').onClick;
  const fail = (...args) => { harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2](...args); renderApp(); };
  fail('run "live" not found');
  expect(button('Retry follow')).toBeTruthy();
  expect(toolbarRun().disabled).toBe(true);
  if (view === 'seeded') {
    button('Open full run').onClick();
    renderApp();
    expect(harness.canvasProps.record.id).toBe('live');
    fail('Permission denied');
    expect(harness.canvasProps.record.id).toBe('live');
    fail('');
  }
  fail('Record unavailable', { kind: 'not_found' });
  if (view === 'seeded') {
    expect(harness.canvasProps).toBeNull();
    expect(findProps(harness.rendered, el => el.props?.className === 'removed-tag').children).toBe('Removed');
    button('Back to Runs').onClick();
    renderApp();
    button('Canvas').onClick();
    renderApp();
  }
  openFull();
  renderApp();
  expect(harness.canvasProps.stepRun).toMatchObject({ removed: true, record: null, followError: '', error: '' });
  expect(findProps(harness.rendered, el => el.props?.className === 'live-status state removed').children).toBe('removed');
  expect(button('Retry follow')).toBeNull();
  expect(button('Stop')).toBeNull();
  expect(button('Open full run')).toBeNull();
  expect(toolbarRun().disabled).toBe(false);
  expect(hasErrorNotice(harness.rendered)).toBe(false);
});

it('shows Removed locally for missing runs and clears it on the next opening', async () => {
  renderApp();
  await flush(8);
  button('Runs').onClick();
  renderApp();
  expect(screenProps(Runs)).toMatchObject({ perform: expect.any(Function), ask: expect.any(Function), pending: [] });
  screenProps(Runs).showRun('gone');
  renderApp();
  const fail = harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2];
  fail('Record unavailable', { kind: 'not_found' });
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'removed-tag').children).toBe('Removed');
  expect(findProps(harness.rendered, el => el.props?.children === 'Opening run…')).toBeNull();
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  expect(harness.canvasProps).toBeNull();
  button('Back to Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('other');
  renderApp();
  fail('Record unavailable', { kind: 'not_found' });
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.children === 'Opening run…')).toBeTruthy();
  harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2]('Connection failed');
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.role === 'alert').children).toBe('Connection failed');
  expect(findProps(harness.rendered, el => el.props?.children === 'Opening run…')).toBeNull();
  expect(button('Back to Runs').disabled).toBe(false);
});

it('settles a corrupt run lookup, keeps Back available and clears the failure on reopening', async () => {
  renderApp();
  await flush(8);
  button('Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('broken');
  renderApp();
  const fail = harness.replyHandlers.findLast(([op]) => op === 'runs follow')[2];
  const error = Object.assign(new Error('Invalid record state'), { kind: 'corrupt' });
  fail(error.message, error);
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.children === 'Opening run…')).toBeNull();
  expect(findProps(harness.rendered, el => el.props?.role === 'alert').children).toBe('Run broken is corrupt and cannot be opened. Invalid record state');
  expect(harness.canvasProps).toBeNull();
  expect(button('Back to Runs').disabled).toBe(false);
  button('Back to Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('broken');
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.children === 'Opening run…')).toBeTruthy();
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  followRecord({ id: 'broken', node: 'saved', state: 'done', workflow: {} });
  expect(harness.canvasProps.record.id).toBe('broken');
});

it.each([['not_found', 'removed'], ['corrupt', 'corrupt']])('retains a %s source ID and step without a broken link or global warning', async (kind, label) => {
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('copy');
  renderApp();
  followRecord({ id: 'copy', node: 'w', state: 'done', workflow: {}, source: { run: 'original', step: 'read' } });
  const slots = [];
  let Source;
  const source = findProps(harness.rendered, el => {
    if (el.props?.source?.run !== 'original' || !el.props.showRun) return false;
    Source = el.type;
    return true;
  });
  const report = vi.fn(source.fail);
  const draw = () => runIn(slots, () => Source({ ...source, fail: report }));
  expect(findProps(draw(), el => el.type === 'button').children).toBe('original');
  const fail = harness.replyHandlers.findLast(([op]) => op === 'runs show')[2];
  const error = Object.assign(new Error('Record unavailable'), { kind });
  fail(error.message, error);
  const unavailable = draw();
  const tag = findProps(unavailable, el => el.props?.className === 'removed-tag');
  expect(tag.children.join('')).toBe('original (' + label + ')');
  if (kind === 'corrupt') expect(tag.title).toBe(error.message);
  expect(findProps(unavailable, el => el.type === 'button')).toBeNull();
  expect(findProps(unavailable, el => el.props?.children?.includes?.('read'))).toBeTruthy();
  expect(report).not.toHaveBeenCalled();
  renderApp();
  expect(button('Run again').disabled).toBe(false);
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  fail('Permission denied');
  expect(report).toHaveBeenCalledExactlyOnceWith('Permission denied');
  expect(findProps(draw(), el => el.type === 'button').children).toBe('original');
  renderApp();
  expect(hasErrorNotice(harness.rendered)).toBe(true);
});

it.each(['lookup', 'start'])('keeps a removed preview source local and blocks subsequent starts on %s', async action => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = (op, run, step, start) => (async function* () {
    if (op !== 'runs from') return;
    if (start) throw Object.assign(new Error('Source unavailable'), { kind: 'not_found' });
    yield { source: { run, step }, workflow };
  })();
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('source');
  renderApp();
  followRecord({ id: 'source', node: 'saved', workflow, state: 'done', finished: 'now' });
  await harness.canvasProps.onFrom('task');
  renderApp();
  const start = button('Start run').onClick;
  const slots = [];
  const draw = () => {
    let Source;
    const props = findProps(harness.rendered, el => {
      if (!el.props?.onMissing) return false;
      Source = el.type;
      return true;
    });
    return runIn(slots, () => Source(props));
  };
  draw();
  if (action === 'lookup') harness.replyHandlers.findLast(([op]) => op === 'runs show')[2]('Source unavailable', { kind: 'not_found' });
  else await start();
  renderApp();
  expect(button('Start run').disabled).toBe(true);
  expect(findProps(draw(), el => el.props?.className === 'removed-tag').children.join('')).toBe('source (removed)');
  expect(hasErrorNotice(harness.rendered)).toBe(false);
  await button('Start run').onClick();
  await start();
  expect(harness.calls.filter(([op, , , start]) => op === 'runs from' && start)).toHaveLength(action === 'lookup' ? 0 : 1);
  expect(button('Back').disabled).toBe(false);
});

it('ignores stale Runs navigation after leaving and returning and after opening a different run', async () => {
  renderApp();
  await flush(8);
  button('Runs').onClick();
  renderApp();
  const early = screenProps(Runs).showRun;
  button('When').onClick();
  renderApp();
  early('late');
  renderApp();
  expect(screenProps(When)).toBeTruthy();
  button('Runs').onClick();
  renderApp();
  early('late');
  renderApp();
  const open = screenProps(Runs).showRun;
  open('chosen');
  open('late');
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', 'chosen']);
  expect(harness.replies).not.toContainEqual(['runs follow', 'late']);
});

it('runs a derived record again by its own ID and ignores a late reply after leaving the viewer', async () => {
  const reply = Promise.withResolvers();
  harness.callImpl = op => (async function* () { if (op === 'runs again') yield reply.promise; })();
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('copy');
  renderApp();
  followRecord({ id: 'copy', node: 'saved', workflow: {}, state: 'done', source: { run: 'removed', step: 'read' } });
  const pending = button('Run again').onClick();
  expect(harness.calls).toContainEqual(['runs again', 'copy']);
  button('Runs').onClick();
  renderApp();
  reply.resolve('late');
  await pending;
  renderApp();
  expect(screenProps(Runs)).toBeTruthy();
  expect(harness.replies).not.toContainEqual(['runs follow', 'late']);
});

it('keeps the open When composer and its note and inputs across a visit to Secrets', async () => {
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  const { When: RealWhen } = await vi.importActual('./When');
  const slots = [], draw = () => runIn(slots, () => RealWhen(screenProps(When)));
  const triggerButton = (tree, label) => findProps(tree, el => el.type === 'button' && el.props.children === label);
  triggerButton(draw(), '+ New trigger').onClick();
  renderApp();
  findProps(draw(), el => el.props?.['aria-label'] === 'Trigger note').onChange({ target: { value: 'Morning digest' } });
  renderApp();
  findProps(draw(), el => el.props?.['aria-label'] === 'Trigger kind').onChange({ target: { value: 'schedule.every' } });
  renderApp();
  screenProps(When).showSecrets('token');
  renderApp();
  expect(screenProps(Secrets).presetName).toBe('token');
  button('When').onClick();
  renderApp();
  expect(screenProps(When).composerOpen).toBe(true);
  expect(screenProps(When).draft).toMatchObject({ doc: 'Morning digest', steps: { event: { use: 'schedule.every' } } });
  const reopened = runIn([], () => RealWhen(screenProps(When)));
  expect(findProps(reopened, el => el.props?.['aria-label'] === 'Trigger note').value).toBe('Morning digest');
});

async function triggerComposer() {
  const { When: RealWhen, triggerDraft } = await vi.importActual('./When');
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  const draft = triggerDraft('notify', { config: { limit: 2 } });
  draft.steps.event.use = 'timer';
  screenProps(When).setDraft(draft);
  screenProps(When).setComposerOpen(true);
  renderApp();
  const slots = [], draw = (state = slots) => runIn(state, () => RealWhen(screenProps(When)));
  const form = () => findProps(draw(), el => el.type === 'form');
  const checkValidity = vi.fn(() => true);
  const submit = () => form().onSubmit({ preventDefault() {}, currentTarget: { checkValidity } });
  const checked = () => harness.replyHandlers.findLast(([op]) => op === 'check')[1](emptyReport);
  return { draw, draft, form, checkValidity, submit, checked };
}

it.each(['input', 'invalid'])('cancels a trigger add waiting for checks on subsequent %s', async reason => {
  const { draw, form, checkValidity, submit, checked } = await triggerComposer();
  submit();
  draw();
  if (reason === 'input') {
    form().onInputCapture();
    expect(harness.cancelProposal).toHaveBeenCalledOnce();
  } else checkValidity.mockReturnValue(false);
  checked();
  draw();
  expect(checkValidity).toHaveBeenCalledTimes(reason === 'invalid' ? 1 : 0);
  expect(harness.calls.some(([op]) => op === 'trigger add')).toBe(false);
});

it.each(['invalid', 'detached'])('blocks trigger submission with an %s inline draft until the edits are discarded', async state => {
  const { draw, draft, submit, checked, checkValidity } = await triggerComposer();
  const path = ['steps', 'inner', 'in', 'options'];
  const id = handle(['steps', 'run', 'in', 'box']) + ':' + handle(path);
  // A check is already pending when an inline field unmounts.
  submit();
  draw();
  screenProps(When).onDraftChange(id, { path, text: '{', error: state === 'invalid' ? 'Incomplete' : '', detached: state === 'detached' });
  renderApp();
  checked();
  const add = () => findProps(draw(), el => el.props?.type === 'submit');
  expect(add().disabled).toBe(true);
  const notice = findProps(draw(), el => el.props?.role === 'alert');
  expect(notice.children[0]).toBe('Finish or discard invalid draft edits before adding this trigger.');
  submit();
  draw();
  expect(checkValidity).not.toHaveBeenCalled();
  expect(harness.calls.some(([op]) => op === 'trigger add')).toBe(false);
  findProps(notice.children, el => el.props?.children === 'Discard draft edits').onClick();
  renderApp();
  expect(screenProps(When).drafts).toEqual({});
  expect(screenProps(When).draft).toBe(draft);
  expect(add().disabled).toBeFalsy();
  expect(harness.calls.some(([op]) => op === 'trigger add')).toBe(false);
  submit();
  draw();
  await flush();
  expect(harness.calls).toContainEqual(['trigger add', draft]);
});

it.each(['unchanged', 'reopened', 'new note', 'field edit'])('resets only the submitted trigger composer after a delayed add (%s)', async action => {
  const pending = Promise.withResolvers();
  harness.callImpl = op => (async function* () { if (op === 'trigger add') yield pending.promise; })();
  const { draw, draft, submit, checked } = await triggerComposer();
  draw();
  checked();
  submit();
  draw();
  renderApp();
  expect(harness.calls).toContainEqual(['trigger add', draft]);
  if (action === 'reopened' || action === 'new note') {
    screenProps(When).showSecrets();
    renderApp();
    button('When').onClick();
    renderApp();
    if (action === 'new note') findProps(draw([]), el => el.props?.['aria-label'] === 'Trigger note').onChange({ target: { value: 'Next trigger' } });
  }
  if (action === 'field edit') screenProps(When).onDraftChange('limit', { text: '', error: 'Enter a number.' });
  renderApp();
  pending.resolve();
  await flush(8);
  const props = screenProps(When);
  expect(props.pending).not.toContain('trigger add');
  expect(props.composerOpen).toBe(action !== 'unchanged');
  expect(props.draft.steps.run.use).toBe(action === 'unchanged' ? '' : 'notify');
  if (action === 'new note') expect(props.draft.doc).toBe('Next trigger');
  if (action === 'field edit') expect(props.drafts.limit.error).toBe('Enter a number.');
});

it.each(['json', 'kv-num'])('retains an invalid %s field draft across Secrets and clears it when changing the target', async controlKind => {
  const { draw } = await triggerComposer();
  const field = tree => findProps(tree, el => el.props?.label === 'config' && el.props.path);
  const config = field(draw());
  const path = controlKind === 'json' ? config.path : [...config.path, 'limit'];
  const id = handle(path);
  const draft = { path, rootStep: 'run', controlKind, shape: controlKind === 'json' ? 'object' : 'number',
    text: controlKind === 'json' ? '{' : '', error: 'Incomplete' };
  config.onDraftChange(id, draft);
  renderApp();
  config.onManageSecrets('key');
  config.onDraftChange(id, previous => ({ ...previous, detached: true }));
  renderApp();
  button('When').onClick();
  renderApp();
  const reopened = draw([]);
  expect(field(reopened).drafts[id]).toEqual({ ...draft, detached: true });
  findProps(reopened, el => el.props?.['aria-label'] === 'Node to run').onChange({ target: { value: 'other' } });
  renderApp();
  expect(screenProps(When).drafts).toEqual({});
});

it('confirms replacing a note-only trigger draft with Run without you before navigating', async () => {
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  screenProps(When).setDraft(previous => ({ ...previous, doc: 'Keep my note' }));
  button('Canvas').onClick();
  renderApp();
  const preset = () => harness.canvasProps.onTriggerFromRun('saved', { text: '=literal' });
  preset();
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.label === 'Replace trigger form?')).toBeTruthy();
  button('Cancel').onClick();
  renderApp();
  expect(screenProps(When)).toBeNull();
  preset();
  renderApp();
  button('Replace').onClick();
  renderApp();
  const { When: RealWhen } = await vi.importActual('./When');
  expect(screenProps(When).draft.doc).toBe('Keep my note');
  runIn([], () => RealWhen(screenProps(When)));
  renderApp();
  expect(screenProps(When).draft.doc).toBeUndefined();
  expect(screenProps(When).draft.steps.run).toMatchObject({ use: 'saved', in: { text: '==literal' } });
});

it('opens an empty trigger list once, keeps event data in the field header and resets after adding', async () => {
  const { When: RealWhen } = await vi.importActual('./When');
  const slots = [], focus = vi.fn();
  const catalog = [{ name: 'timer', trigger: true, outputs: { date: 'text' } }, { name: 'notify', inputs: { text: 'text' } }];
  const draw = () => runIn(slots, () => RealWhen({ catalog, perform: fn => fn(), fail: vi.fn() }));
  const byLabel = label => findProps(draw(), el => el.props?.['aria-label'] === label);
  const byButton = label => findProps(draw(), el => el.type === 'button' && el.props.children === label);
  const reply = (name, data) => harness.replyHandlers.findLast(([op]) => op === name)[1](data);
  expect(byButton('+ New trigger')).toBeTruthy();
  reply('trigger list', []);
  byButton('Close').ref.current = { focus };
  const blur = vi.fn();
  harness.shortcuts.close({ target: { blur } }, true);
  expect(blur).toHaveBeenCalledOnce();
  expect(byButton('Close')).toBeTruthy();
  harness.shortcuts.close();
  expect(focus).toHaveBeenCalledOnce();
  reply('trigger list', []);
  const empty = findProps(draw(), el => el.props?.className === 'empty-state');
  expect(findProps(empty.children, el => el.props?.children === '+ New trigger')).toBeTruthy();
  byButton('+ New trigger').onClick();
  byLabel('Trigger note').onChange({ target: { value: 'Morning' } });
  byLabel('Node to run').onChange({ target: { value: 'notify' } });
  expect(byLabel('Use event data for text')).toBeNull();
  byLabel('Trigger kind').onChange({ target: { value: 'timer' } });
  const field = () => findProps(draw(), el => el.props?.label === 'text' && el.props?.path);
  expect(field().children.props['aria-label']).toBe('Use event data for text');
  field().children.props.onChange({ target: { value: 'date' } });
  expect(field().value).toBe('=event.date');
  reply('check', emptyReport);
  findProps(draw(), el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  draw();
  await vi.waitFor(() => expect(focus).toHaveBeenCalledTimes(2));
  expect(harness.calls).toContainEqual(['trigger add', expect.objectContaining({
    doc: 'Morning', steps: expect.objectContaining({ run: expect.objectContaining({ in: { text: '=event.date' } }) }),
  })]);
  byButton('+ New trigger').onClick();
  expect(byLabel('Trigger note').value).toBe('');
  expect(byLabel('Node to run').value).toBe('');
});

it.each(['away', 'remounted', 'showing a stale snapshot'])('guards a removed trigger when removal finishes while When is %s', async timing => {
  const { When: RealWhen, triggerDraft } = await vi.importActual('./When');
  const workflow = triggerDraft('notify');
  workflow.steps.event.use = 'timer';
  const row = { name: 'daily', workflow, version: 'v1', state: 'off' };
  const delayed = Promise.withResolvers();
  harness.callImpl = async function* (operation) {
    if (operation === 'trigger remove') await delayed.promise;
  };
  const complete = async () => { delayed.resolve(); await flush(8); renderApp(); };
  let slots = [];
  const draw = () => runIn(slots, () => RealWhen(screenProps(When)));
  const list = () => harness.replyHandlers.findLast(([op]) => op === 'trigger list')[1];
  const edit = () => findProps(draw(), el => el.props?.children === 'Edit');
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  draw();
  const original = list();
  original([row]);
  renderApp();
  const staleEdit = edit();
  findProps(draw(), el => el.props?.children === 'Remove').onClick();
  renderApp();
  button('Remove trigger').onClick();
  renderApp();
  expect(screenProps(When).pending).toContain('trigger remove:daily');
  screenProps(When).showSecrets();
  renderApp();
  expect(screenProps(Secrets)).toBeTruthy();
  if (timing === 'away') await complete();
  button('When').onClick();
  renderApp();
  slots = [];
  draw();
  const stale = timing === 'away' ? original : list();
  if (timing === 'showing a stale snapshot') {
    stale([row]);
    expect(edit().disabled).toBe(true);
  }
  if (timing !== 'away') await complete();
  expect(edit()).toBeNull();
  const fresh = list();
  stale([row]);
  expect(edit()).toBeNull();
  staleEdit.onClick();
  renderApp();
  expect(screenProps(When).editing).toBeNull();
  fresh([{ ...row, version: 'v2' }]);
  expect(edit().disabled).toBe(false);
  edit().onClick();
  renderApp();
  expect(screenProps(When).editing).toMatchObject({ name: 'daily', version: 'v2' });
});

it.each([undefined, 'trigger changed on disk', 'Failed to fetch'])('clears only the trigger list error on retry (newer action error %s)', async newer => {
  const { useReply } = await vi.importActual('./ui');
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  const { fail, perform } = screenProps(When);
  const alert = () => findProps(harness.rendered, el => el.props?.role === 'alert')?.children[0].props.children[0];
  const receive = vi.fn();
  let offline = true;
  harness.callImpl = async function* (operation) {
    if (operation !== 'trigger list') return;
    if (offline) throw new Error('Failed to fetch');
    yield [];
  };
  vi.useFakeTimers();
  try {
    runIn([], () => useReply('trigger list', [], receive, fail, true));
    await vi.advanceTimersByTimeAsync(10);
    renderApp();
    expect(alert()).toBe('Failed to fetch');
    if (newer) await perform(async () => { throw new Error(newer); }, 'trigger save');
    offline = false;
    await vi.advanceTimersByTimeAsync(1500);
    renderApp();
    expect(receive).toHaveBeenCalledExactlyOnceWith([]);
    expect(alert()).toBe(newer);
  } finally { vi.useRealTimers(); }
});

it.each([false, true])('keeps the trigger edit target through Secrets and reconciles its save (continued typing %s)', async typing => {
  const { When: RealWhen, triggerDraft } = await vi.importActual('./When');
  const workflow = triggerDraft('notify');
  workflow.steps.event.use = 'timer';
  const delayed = Promise.withResolvers();
  harness.callImpl = op => (async function* () { if (op === 'trigger save') yield delayed.promise; })();
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  const draw = slots => runIn(slots, () => RealWhen(screenProps(When)));
  const initial = [];
  draw(initial);
  harness.replyHandlers.findLast(([op]) => op === 'trigger list')[1]([{ name: 'daily', workflow, version: 'v1', state: 'off' }]);
  renderApp();
  findProps(draw(initial), el => el.props?.children === 'Edit').onClick();
  renderApp();
  screenProps(When).showSecrets();
  renderApp();
  button('When').onClick();
  renderApp();
  const reopened = [];
  const form = findProps(draw(reopened), el => el.type === 'form');
  expect(findProps(form.children, el => el.props?.children === 'Save trigger')).toBeTruthy();
  form.onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  harness.replyHandlers.findLast(([op]) => op === 'check')[1](emptyReport);
  draw(reopened);
  renderApp();
  if (typing) {
    findProps(draw(reopened), el => el.props?.['aria-label'] === 'Trigger note').onChange({ target: { value: 'Still typing' } });
    renderApp();
  }
  const saved = { ...workflow, doc: 'Normalized' };
  delayed.resolve({ version: 'v2', workflow: saved });
  await flush(8);
  expect(harness.calls).toContainEqual(['trigger save', 'daily', 'v1', workflow]);
  if (typing) {
    expect(screenProps(When).editing).toMatchObject({ name: 'daily', version: 'v2', original: content(saved) });
    expect(screenProps(When).draft.doc).toBe('Still typing');
    expect(screenProps(When).composerOpen).toBe(true);
    return;
  }
  expect(screenProps(When).editing).toBeNull();
  expect(screenProps(When).composerOpen).toBe(false);
  expect(screenProps(When).draft).toEqual(triggerDraft());
});

it('groups trigger cards, keeps the last failure and confirms replacing a note-only draft', async () => {
  const { When: RealWhen, triggerDraft } = await vi.importActual('./When');
  const slots = [], ask = vi.fn(), showRuns = vi.fn(), showRun = vi.fn();
  const draw = () => runIn(slots, () => RealWhen({ catalog: [], perform: fn => fn(), ask, showRun, showRuns }));
  const workflow = triggerDraft('notify', { text: '=event.date' });
  workflow.doc = '  Daily notice  ';
  workflow.steps.event = { use: 'timer', in: { seconds: 60 } };
  const row = { name: 'timer-1', state: 'on', workflow, current: { id: 'busy', state: 'waiting' }, waiting: 2,
    last: { id: 'ok', state: 'done' }, last_failure: { id: 'bad', state: 'interrupted' } };
  draw();
  harness.replyHandlers.findLast(([op]) => op === 'trigger list')[1]([
    { name: 'disabled', state: 'off', workflow }, row, { name: 'broken', error: 'Invalid workflow' },
  ]);
  const tree = draw();
  const groups = findProps(tree, el => el.type === 'section').children.at(-1);
  expect(groups.map(group => group.key)).toEqual(['error', 'on', 'off']);
  const card = findProps(tree, el => el.key === row.name);
  expect(findProps(card.children, el => el.props?.className === 'state waiting').children[0]).toBe('waiting');
  const action = label => findProps(card.children, el => el.type === 'button' && el.props.children === label);
  expect(findProps(card.children, el => el.type === 'strong').children).toBe('Daily notice');
  expect(findProps(card.children, el => el.props?.className === 'trigger-sentence').children.join('')).toBe('When timer (seconds: 60) → Run notify (text: =event.date)');
  for (const id of ['busy', 'ok', 'bad']) {
    findProps(card.children, el => el.props?.title === id).onClick();
    expect(showRun).toHaveBeenLastCalledWith(id);
  }
  action('View runs').onClick();
  expect(showRuns).toHaveBeenCalledWith(row.name);
  expect(action('Clear')).toBeTruthy();
  expect(findProps(groups[2], el => el.props?.className === 'waiting-pill')).toBeNull();
  findProps(tree, el => el.props?.children === '+ New trigger').onClick();
  const note = () => findProps(draw(), el => el.props?.['aria-label'] === 'Trigger note');
  note().onChange({ target: { value: 'My note' } });
  findProps(draw(), el => el.props?.children === 'Duplicate').onClick();
  expect(ask).toHaveBeenCalledWith('Replace trigger draft?', expect.any(String), 'Duplicate', expect.any(Function));
  expect(note().value).toBe('My note');
  ask.mock.lastCall[3]();
  expect(note().value).toBe(workflow.doc);
  expect(findProps(draw(), el => el.props?.['aria-label'] === 'Node to run').value).toBe('notify');
});

it('restores filtered Runs and When directly without validating the hidden editor', async () => {
  renderApp();
  await flush(8);
  button('When').onClick();
  renderApp();
  screenProps(When).showRuns('schedule');
  renderApp();
  expect(screenProps(Runs).filters).toEqual({ node: '', state: '', trigger: 'schedule' });
  const filters = { node: 'saved', state: 'failed', trigger: 'schedule' };
  screenProps(Runs).onFiltersChange(filters);
  renderApp();
  screenProps(Runs).showRun('from-list');
  renderApp();
  const invalid = vi.fn(() => false);
  document.querySelector = () => ({ reportValidity: invalid });
  button('Back to Runs').onClick();
  renderApp();
  expect(screenProps(Runs).filters).toEqual(filters);
  document.querySelector = () => null;
  button('When').onClick();
  renderApp();
  screenProps(When).showRun('from-trigger');
  renderApp();
  document.querySelector = () => ({ reportValidity: invalid });
  button('Back to When').onClick();
  renderApp();
  expect(screenProps(When)).toBeTruthy();
  expect(invalid).not.toHaveBeenCalled();
});

it.each(['inner', '(inline)', 'tool'])('debugs a nested %s call from the enclosing step and opens the identifiable workflow', async name => {
  const root = { steps: { batch: { use: 'map' } } };
  const inner = { steps: { read: { use: 'noop' } } };
  const nodes = [{ name: 'saved', version: '1', workflow: root }, { name: 'inner', version: '2', workflow: inner }];
  harness.callImpl = (op, id, step) => (async function* () {
    if (op === 'nodes') yield nodes;
    if (op === 'show') yield nodes.find(node => node.name === id);
    if (op === 'runs from') yield { source: { run: id, step }, workflow: root };
  })();
  renderApp();
  await flush(10);
  harness.canvasProps.onEdit({ doc: 'Unsaved draft' });
  renderApp();
  button('Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('root-id');
  renderApp();
  const call = { node: name, state: 'failed', workflow: name === 'tool' ? undefined : inner, steps: { read: { state: 'failed' } } };
  followRecord({ id: 'root-id', node: 'saved', workflow: root, state: 'failed', finished: 'now',
    steps: { batch: { node: 'map', state: 'failed', steps: { second: call } } } });
  expect(button('Run from batch')).toBeNull();
  harness.canvasProps.onCall(['batch', 'second']);
  renderApp();
  await button('Run from batch').onClick();
  renderApp();
  expect(harness.calls).toContainEqual(['runs from', 'root-id', 'batch', false]);
  const preview = findProps(harness.rendered, el => el.props?.label === 'Run from here preview');
  expect(findProps(preview.children, el => el.props?.role === 'status').children.props.children.join('')).toMatch(/batch.*every call.*external systems/);
  preview.onClose();
  renderApp();
  await button(name === 'inner' ? 'Open inner in editor' : 'Open in editor').onClick();
  renderApp();
  expect(button('Discard changes')).toBeTruthy();
  button('Discard changes').onClick();
  await flush();
  expect(harness.canvasProps.workflowName).toBe(name === 'inner' ? 'inner' : 'saved');
  expect(harness.canvasProps.focusRequest.nodeId).toBe(handle(['steps', name === 'inner' ? 'read' : 'batch']));
  harness.replies = [];
  button('Back to run').onClick();
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', 'root-id']);
});

async function openNestedFullRun(previewDelay) {
  const workflow = { steps: { batch: { use: 'map' } }, view: { positions: { batch: { x: 80, y: 40 } } } };
  const inner = { steps: { failed: { use: 'noop' }, read: { use: 'noop' } }, view: { positions: { read: { x: 10, y: 20 } } } };
  const nodes = [{ name: 'saved', version: '1', workflow }, { name: 'inner', version: '1', workflow: inner }];
  harness.callImpl = (op, id, step, value) => (async function* () {
    if (op === 'nodes') yield nodes;
    if (op === 'show') yield nodes.find(node => node.name === id);
    if (op === 'run') yield 'root-id';
    if (op === 'save') yield (nodes[0] = { name: id, version: '2', workflow: value });
    if (op === 'runs from') {
      await previewDelay;
      yield { source: { run: id, step }, workflow: nodes[0].workflow };
    }
  })();
  await openSaved(workflow);
  toolbarRun().onClick();
  await flush(8);
  const second = { node: 'inner', workflow: inner, state: 'failed',
    steps: { failed: { node: 'noop', state: 'failed' }, read: { node: 'noop', state: 'done' } } };
  const outer = { id: 'root-id', node: 'saved', workflow, state: 'failed', finished: 'now',
    steps: { batch: { node: 'map', state: 'failed', steps: { 2: second } } } };
  followRecord(outer);
  harness.canvasProps.onEdit({ ...workflow, doc: 'Edited after running' });
  renderApp();
  button('Open full run').onClick();
  renderApp();
  harness.canvasProps.onCall(['batch', '2']);
  renderApp();
  return outer;
}

it('cancels a pending nested preview when navigating to the root breadcrumb', async () => {
  const delayed = Promise.withResolvers();
  await openNestedFullRun(delayed.promise);
  const pending = button('Run from batch').onClick();
  renderApp();
  expect(button('Run from batch').disabled).toBe(true);
  const trail = findProps(harness.rendered, el => el.props?.className === 'run-trail');
  findProps(trail.children, el => el.type === 'button' && el.props.children === 'saved').onClick();
  renderApp();
  expect(harness.canvasProps.onFrom).toBeTypeOf('function');
  delayed.resolve();
  await pending;
  renderApp();
  expect(button('Start run')).toBeNull();
  expect(harness.canvasProps.record.id).toBe('root-id');
});

it('keeps the nested repeat warning in the refreshed preview after Save first', async () => {
  await openNestedFullRun();
  await button('Run from batch').onClick();
  renderApp();
  await button('Save first').onClick();
  await flush();
  expect(harness.calls.filter(([op]) => op === 'runs from')).toHaveLength(2);
  expect(button('Save first')).toBeNull();
  const preview = findProps(harness.rendered, el => el.props?.label === 'Run from here preview');
  const warning = findProps(preview.children, el => el.props?.className === 'notice disk-change' && el.props.role === 'status');
  expect(findProps(warning.children, el => el.type === 'span').children.join('')).toBe(
    'Running from “batch” repeats every call in that step, including any effects on external systems.');
});

it.each(['failed', 'read'])('opens the inner workflow focused on %s and keeps the outer run separate on return', async step => {
  const outer = await openNestedFullRun();
  if (step === 'read') {
    harness.canvasProps.onCall(['read']);
    renderApp();
  }
  await button('Open inner in editor').onClick();
  renderApp();
  expect(button('Discard changes')).toBeTruthy();
  button('Discard changes').onClick();
  await flush();
  expect(harness.canvasProps.workflowName).toBe('inner');
  expect(harness.canvasProps.focusRequest.nodeId).toBe(handle(['steps', step]));
  expectSeparateReturn(outer);
});

it('keeps an unsaved draft run separate from its saved child with the same name', async () => {
  const workflow = { steps: { read: { use: 'noop' } }, view: { positions: { read: { x: 10, y: 20 } } } };
  const saved = { name: 'draft', version: '1', workflow };
  const outer = { id: 'unsaved', node: 'draft', unsaved: true, state: 'done', finished: 'now',
    workflow: { steps: { child: { use: 'draft' } }, view: { positions: { child: { x: 80, y: 40 } } } },
    steps: { child: { node: 'draft', workflow, state: 'done' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [saved];
    if (op === 'show') yield saved;
  })();
  renderApp();
  await flush(10);
  button('Runs').onClick();
  renderApp();
  screenProps(Runs).showRun(outer.id);
  renderApp();
  followRecord(outer);
  harness.canvasProps.onCall(['child']);
  renderApp();
  await button('Open draft in editor').onClick();
  await flush();
  expect(harness.canvasProps.workflowName).toBe('draft');
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expectSeparateReturn(outer);
});

function expectSeparateReturn(outer) {
  const { workflowName, workflow } = harness.canvasProps;
  harness.replies = [];
  button('Back to run').onClick();
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', outer.id]);
  followRecord(outer);
  expect(harness.canvasProps.record.id).toBe(outer.id);
  expect(harness.canvasProps.workflow.view).toEqual(outer.workflow.view);
  expect(harness.canvasProps.onUse).toBeUndefined();
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.workflowName).toBe(workflowName);
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expect(harness.canvasProps.stepRun).toBeNull();
  expect(button('Open full run')).toBeNull();
}

it.each([false, true])('opens the root workflow in the editor and focuses the failed or drilled step (unsaved %s)', async unsaved => {
  const workflow = { steps: { failed: { use: 'noop' }, drilled: { use: 'box' } } };
  const node = { name: 'saved', workflow, version: '1' };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [node];
    if (op === 'show') yield node;
  })();
  renderApp();
  await flush(10);
  button('Runs').onClick();
  renderApp();
  screenProps(Runs).showRun('r', { kind: 'runs' });
  renderApp();
  const record = { id: 'r', node: 'saved', workflow, unsaved, state: 'failed', finished: 'now',
    steps: { failed: { state: 'failed' }, drilled: { node: 'box' } } };
  followRecord(record);
  if (unsaved) {
    harness.canvasProps.onCall(['drilled']);
    renderApp();
  }
  await button('Open in editor').onClick();
  await flush();
  expect(harness.canvasProps.workflow).toEqual(workflow);
  expect(harness.canvasProps.workflowName).toBe(unsaved ? '' : 'saved');
  expect(harness.canvasProps.focusRequest.nodeId).toBe(handle(['steps', unsaved ? 'drilled' : 'failed']));
  button('Back to run').onClick();
  renderApp();
  followRecord(record);
  expect(harness.canvasProps.onUse).toBeTypeOf('function');
  button('Back to editing').onClick();
  renderApp();
  expect(harness.canvasProps.stepRun?.id).toBe(record.id);
});

it.each(['a', 'b'])('ignores a delayed Run from here preview after navigating from a to %s', async next => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const delayed = Promise.withResolvers();
  const openRun = id => {
    harness.canvasProps.onOpenRun(id);
    renderApp();
    followRecord({ id, node: 'saved', workflow, finished: 'now', state: 'done' });
  };
  harness.callImpl = op => (async function* () {
    if (op === 'runs from') yield delayed.promise;
  })();
  renderApp();
  await flush(8);
  openRun('a');
  const pending = harness.canvasProps.onFrom('task');
  renderApp();
  button('Back to editing').onClick();
  renderApp();
  openRun(next);
  expect(harness.canvasProps.onFrom).toBeTypeOf('function');
  delayed.resolve({ source: { run: 'a', step: 'task' }, workflow });
  await pending;
  renderApp();
  expect(button('Start run')).toBeNull();
  expect(harness.canvasProps.record.id).toBe(next);
});

it('blocks Run from here while Run again awaits its ID, including a retained canvas handler', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const started = Promise.withResolvers();
  harness.callImpl = op => (async function* () {
    if (op === 'runs again') yield started.promise;
  })();
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('source');
  renderApp();
  followRecord({ id: 'source', node: 'saved', workflow, finished: 'now', state: 'done' });
  const from = harness.canvasProps.onFrom;
  const pending = button('Run again').onClick();
  from('task');
  renderApp();
  expect(harness.canvasProps.onFrom).toBeUndefined();
  from('task');
  expect(harness.calls.some(([op]) => op === 'runs from')).toBe(false);
  started.resolve('second');
  await pending;
  renderApp();
  expect(harness.replies).toContainEqual(['runs follow', 'second']);
});

it('keeps a dispatched Run from here through Escape, source navigation and repeated Start', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  const lookup = Promise.withResolvers(), started = Promise.withResolvers();
  harness.callImpl = (op, run, step, start) => (async function* () {
    if (op === 'runs from') yield start ? started.promise : lookup.promise;
  })();
  const dialog = () => findProps(harness.rendered, el => el.props?.label === 'Run from here preview');
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('source');
  renderApp();
  followRecord({ id: 'source', node: 'saved', workflow, finished: 'now', state: 'done' });
  const again = button('Run again').onClick;
  const preview = harness.canvasProps.onFrom('task');
  again();
  renderApp();
  expect(button('Run again').disabled).toBe(true);
  button('Run again').onClick();
  lookup.resolve({ source: { run: 'source', step: 'task' }, workflow });
  await preview;
  renderApp();
  expect(button('Run again').disabled).toBe(true);
  button('Run again').onClick();
  const start = button('Start run').onClick;
  const pending = start();
  start();
  renderApp();
  expect(button('Start run').disabled).toBe(true);
  expect(button('Back').disabled).toBe(true);
  expect(button('Run again').disabled).toBe(true);
  button('Run again').onClick();
  expect(harness.calls.some(([op]) => op === 'runs again')).toBe(false);
  button('Start run').onClick();
  dialog().onClose();
  const source = findProps(dialog().children, el => el.props?.source?.run === 'source');
  expect(source.disabled).toBe(true);
  source.showRun('source');
  renderApp();
  expect(dialog()).toBeTruthy();
  expect(harness.calls.filter(([op, , , start]) => op === 'runs from' && start)).toHaveLength(1);
  started.resolve('new-run');
  await pending;
  harness.replies = [];
  renderApp();
  expect(dialog()).toBeNull();
  expect(harness.replies).toContainEqual(['runs follow', 'new-run']);
});

it('rejects Start from a closed preview even when the same source run is still open', async () => {
  const workflow = { steps: { task: { use: 'noop' } } };
  harness.callImpl = op => (async function* () {
    if (op === 'runs from') yield { source: { run: 'a', step: 'task' }, workflow };
  })();
  renderApp();
  await flush(8);
  harness.canvasProps.onOpenRun('a');
  renderApp();
  followRecord({ id: 'a', node: 'saved', workflow, finished: 'now', state: 'done' });
  await harness.canvasProps.onFrom('task');
  renderApp();
  const start = button('Start run').onClick;
  button('Back').onClick();
  renderApp();
  await start();
  expect(harness.calls.filter(([op]) => op === 'runs from')).toEqual([['runs from', 'a', 'task', false]]);
});

it.each(['success', 'empty', 'error'])('keeps Run from here after saving only with a fresh preview (%s)', async refresh => {
  const workflow = { steps: { task: { use: 'noop' } } };
  let saved = { name: 'saved', version: '1', workflow };
  let failSave = true;
  harness.callImpl = (op, name, version, value) => (async function* () {
    if (op === 'nodes') yield [saved];
    if (op === 'show') yield saved;
    if (op === 'save' && failSave) throw new Error('Save failed');
    if (op === 'save') yield (saved = { name, workflow: value, version: '2' });
    if (op === 'runs from') {
      if (saved.version === '2' && refresh === 'empty') return;
      if (saved.version === '2' && refresh === 'error') throw new Error('Preview failed');
      yield { source: { step: 'task', run: 'r' }, workflow: saved.workflow };
    }
  })();
  await openSaved(workflow);
  harness.canvasProps.onEdit({ ...workflow, doc: 'edited' });
  renderApp();
  harness.canvasProps.onOpenRun('r');
  renderApp();
  followRecord({ id: 'r', node: 'saved', workflow, finished: 'now', state: 'done' });
  await harness.canvasProps.onFrom('task');
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'notice disk-change')).toBeTruthy();
  await button('Save first').onClick();
  await flush();
  expect(harness.calls.filter(([op]) => op === 'runs from')).toHaveLength(1);
  expect(hasErrorNotice(harness.rendered)).toBe(true);
  failSave = false;
  await button('Save first').onClick();
  await flush();
  expect(harness.calls.filter(([op]) => ['runs from', 'save'].includes(op))).toEqual([
    ['runs from', 'r', 'task', false],
    ['save', 'saved', '1', { ...workflow, doc: 'edited' }],
    ['save', 'saved', '1', { ...workflow, doc: 'edited' }],
    ['runs from', 'r', 'task', false],
  ]);
  expect(button('Save first')).toBeNull();
  expect(!!button('Start run')).toBe(refresh === 'success');
});

it('sends a saved full run to When once without validating the hidden editor', async () => {
  const workflow = { inputs: { text: 'text', attachment: 'file' } };
  harness.callImpl = op => (async function* () {
    if (op === 'nodes') yield [{ name: 'saved', version: '1', workflow }];
  })();
  renderApp();
  await flush(10);
  harness.canvasProps.onOpenRun('r');
  renderApp();
  const record = { id: 'r', node: 'saved', state: 'done', workflow, inputs: { text: '=literal', attachment: { $file: 'abc' } } };
  for (const extra of [{ step: 'task' }, { unsaved: true }, { state: 'running' }]) {
    followRecord({ ...record, ...extra });
    expect(button('Run without you…')).toBeNull();
  }
  followRecord(record);
  const reportValidity = vi.fn();
  document.querySelector = () => ({ reportValidity });
  button('Run without you…').onClick();
  renderApp();
  expect(reportValidity).not.toHaveBeenCalled();
  expect(screenProps(When).preset).toEqual({ id: 1, node: 'saved', inputs: record.inputs });
  expect(screenProps(When).composerOpen).toBe(true);
  screenProps(When).onPresetApplied();
  renderApp();
  expect(screenProps(When).preset).toBeNull();
});

it('opens Secrets with the missing name and clears the preset on normal navigation', async () => {
  const { DiagnosticAction: Action } = await vi.importActual('./ui');
  renderApp();
  harness.canvasProps.onDraftChange('draft', { text: '{bad', detached: true });
  renderApp();
  harness.canvasProps.onOpenRun('failed');
  renderApp();
  followRecord({ id: 'failed', node: 'saved', workflow: {}, state: 'failed', error: 'secret "api_key" is not stored' });
  const action = Action(screenProps(DiagnosticAction));
  action.props.onClick();
  renderApp();
  expect(screenProps(Secrets)).toMatchObject({ presetName: 'api_key', presetId: 1 });
  button('Canvas').onClick();
  renderApp();
  button('Secrets').onClick();
  renderApp();
  expect(screenProps(Secrets).presetName).toBeUndefined();
});

it('resumes an inline-box draft at the outer box even if the inner step name exists outside', () => {
  const outer = ['steps', 'outer', 'in', 'box'], inner = ['steps', 'task', 'in', 'data'];
  renderApp();
  harness.canvasProps.onEdit({ steps: { outer: { use: 'agent' }, task: { use: 'noop' } } });
  harness.canvasProps.onDraftChange(handle(outer) + ':' + handle(inner), { path: inner, text: '{bad', detached: true });
  renderApp();
  button('Resume editing').onClick();
  renderApp();
  expect(harness.canvasProps.focusRequest).toMatchObject({ nodeId: handle(['steps', 'outer']), field: outer });
});

it('resumes, copies and discards a preserved field draft', async () => {
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  try {
    const path = ['steps', 'task', 'in', 'data'];
    renderApp();
    harness.canvasProps.onEdit({ steps: { task: { use: 'noop' } } });
    harness.canvasProps.onDraftChange('draft', { path, text: '{bad', rootStep: 'task', detached: true });
    renderApp();
    button('Resume editing').onClick();
    renderApp();
    expect(harness.canvasProps.focusRequest).toMatchObject({ nodeId: handle(['steps', 'task']), field: path });
    await button('Copy draft').onClick();
    expect(writeText).toHaveBeenCalledWith('{bad');
    renderApp();
    expect(button('Copied')).toBeTruthy();
    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    await button('Copied').onClick();
    renderApp();
    expect(button('Copy draft')).toBeTruthy();
    expect(hasErrorNotice(harness.rendered)).toBe(true);
    button('Discard draft').onClick();
    renderApp();
    expect(button('Resume editing')).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
