import { beforeEach, expect, it, vi } from 'vitest';
import { content, diagnosticAction, emptyReport } from './model';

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
  DiagnosticAction: ({ message, onSecrets, onPlugins }) => {
    const target = message ? diagnosticAction(message) : undefined;
    if (target === 'Secrets' && onSecrets) return { type: 'button', props: { children: 'Open Secrets', onClick: onSecrets } };
    if (target === 'Plugins' && onPlugins) return { type: 'button', props: { children: 'Open Plugins', onClick: onPlugins } };
    return null;
  },
  Dialog: () => null,
  Field: () => null,
  owner: () => null,
  ownsPage: () => true,
  press: fn => fn(),
  useReply: (operation, args, receive) => {
    if (operation) {
      harness.replies.push([operation, ...args]);
      harness.replyHandlers.push([operation, receive]);
    }
  },
  useProposal: (_w, _e, _s, rev) => { harness.proposalRevision = rev; return [null, () => {}]; },
  useShortcuts: handlers => { harness.shortcuts = handlers; },
}));
vi.mock('./client', () => ({
  op: { help: 'help', nodes: 'nodes', runs: 'runs', show: 'show', save: 'save', check: 'check', run: 'run', 'run part': 'run part', 'runs follow': 'runs follow', 'runs from': 'runs from', 'runs again': 'runs again', 'runs stop': 'runs stop', watch: 'watch', 'secret list': 'secret list', 'trigger list': 'trigger list' },
  call: (operation, ...args) => {
    harness.calls.push([operation, ...args]);
    return harness.callImpl(operation, ...args);
  },
}));
vi.mock('./When', () => ({ When: props => { harness.whenProps = props; return null; } }));
vi.mock('./Secrets', () => ({ Secrets: props => { harness.secretsProps = props; return null; } }));
vi.mock('./Runs', () => ({ Runs: () => null }));
vi.mock('./Value', () => ({ Duration: () => null, Value: () => null }));
vi.mock('./Guide', () => ({ Guide: () => null }));
vi.mock('./Plugins', () => ({ Plugins: () => null }));
vi.mock('./Icon', () => ({ Icon: () => null }));

import { App } from './App';
import { Canvas, DiagnosticAction } from './Canvas';
import { When } from './When';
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
  harness.shortcuts = null;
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

  resolveFullRuns([{ node: 'w', inputs: { x: 'from-stale-full-run' } }]);
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.canvasProps.stepRun?.id).toBe('run-b-stepB');
  expect(harness.slots.some(slot => slot && typeof slot === 'object' && slot.x === 'from-stale-full-run')).toBe(false);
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
  await flush(4);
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
  await flush(4);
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

it('keeps an in-flight full run acknowledgement when dismissing an earlier stepRun (#2)', async () => {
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
  await flush(4);
  expect(harness.canvasProps.stepRun?.id).toBe('part-1');

  const fullRunBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.className === 'primary' && el.props?.onClick);
  expect(fullRunBtn).toBeTruthy();
  fullRunBtn.onClick();
  await flush(3);
  expect(typeof resolveRun).toBe('function');

  harness.canvasProps.onDismissStepRun();
  renderApp();
  expect(harness.canvasProps.stepRun).toBeNull();

  resolveRun('full-1');
  await flush(4);
  expect(harness.replies).toContainEqual(['runs follow', 'full-1']);
  expect(harness.canvasProps.onEdit).toBeUndefined();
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

  resolveRunsA([{ node: 'w', inputs: { x: 'stale' } }]);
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
  await flush(4);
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
  resolveRuns([{ node: 'w', inputs: { x: 'cancelled' } }]);
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(false);
  expect(harness.slots.some(slot => slot && typeof slot === 'object' && slot.x === 'cancelled')).toBe(false);

  // Partial run submission: Cancel disabled and Cancel/Escape ignored while op['run part'] is pending.
  harness.canvasProps.onRunPart('stepA');
  await flush(4);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  expect(cancelBtn().disabled).toBe(false);
  findProps(harness.rendered, el => el.props?.label === 'x').onChange('hi');
  renderApp();
  findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault: () => {} });
  await flush(3);
  expect(typeof resolvePart).toBe('function');
  expect(cancelBtn().disabled).toBe(true);
  cancelBtn().onClick();
  harness.shortcuts.close({}, false);
  resolvePart('part-ack');
  await flush(6);
  expect(harness.canvasProps.stepRun?.id).toBe('part-ack');

  // Full run submission: Cancel disabled and Cancel/Escape ignored while op.run is pending.
  expect(fullRunBtn().disabled).toBe(false);
  fullRunBtn().onClick();
  await flush(6);
  expect(hasRunInputsForm(harness.rendered)).toBe(true);
  findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault: () => {} });
  await flush(3);
  expect(typeof resolveRun).toBe('function');
  expect(cancelBtn().disabled).toBe(true);
  cancelBtn().onClick();
  harness.shortcuts.close({}, false);
  resolveRun('full-ack');
  await flush(4);
  expect(harness.replies).toContainEqual(['runs follow', 'full-ack']);
  expect(harness.canvasProps.onEdit).toBeUndefined();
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

  // Return to editing and make local edit (undo history preserved on same-content version sync).
  const backBtn = findProps(harness.rendered, el => el.type === 'button' && el.props?.children === 'Back to editing');
  backBtn.onClick();
  renderApp();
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
  // Seed record slot directly to simulate finished workflow run vs standalone vs failed.
  harness.slots[3] = { id: 'r-empty', node: 'w', state: 'done', workflow: wf, inputs: {}, outputs: {}, steps: {} };
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'empty-outputs')).toBeTruthy();

  // Standalone node run (no workflow) -> does not show hint.
  harness.slots[3] = { id: 'r-empty', node: 'noop', state: 'done', inputs: {}, outputs: {} };
  renderApp();
  expect(findProps(harness.rendered, el => el.props?.className === 'empty-outputs')).toBeNull();

  // Failed workflow run -> does not show hint, and missing-plugin error renders Open Plugins button.
  harness.slots[3] = { id: 'r-empty', node: 'w', state: 'failed', workflow: wf, inputs: {}, outputs: {}, error: 'plugin "openai" is listed but not installed; Add the plugin again' };
  renderApp();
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

  // Verify real Secrets and When register revision-dependent useReply callbacks.
  const { Secrets: RealSecrets } = await vi.importActual('./Secrets');
  const { When: RealWhen } = await vi.importActual('./When');
  const secSlots = [];
  harness.replyHandlers = [];
  runIn(secSlots, () => RealSecrets({ perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, revision: 'r1' }));
  const firstSecretCb = harness.replyHandlers.find(([opName]) => opName === 'secret list')?.[1];
  harness.replyHandlers = [];
  runIn(secSlots, () => RealSecrets({ perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, revision: 'r2' }));
  const secondSecretCb = harness.replyHandlers.find(([opName]) => opName === 'secret list')?.[1];
  expect(typeof firstSecretCb).toBe('function');
  expect(secondSecretCb).not.toBe(firstSecretCb);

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
    if (op === 'runs') yield [{ node: 'w', inputs: { count: 1 } }];
    if (op === 'run') yield 'r';
  })();
  renderApp();
  await flush();
  await harness.canvasProps.onOpen('w');
  renderApp();
  harness.canvasProps.onCheck({ document: content(workflow), report: emptyReport });
  renderApp();
  findProps(harness.rendered, el => el.type === 'button' && el.props.className === 'primary').onClick();
  await flush();
  const field = () => findProps(harness.rendered, el => el.props?.label === 'count');
  const reportValidity = vi.fn(() => false);
  document.querySelector = selector => selector === '#run-inputs :invalid' && field()?.required ? { reportValidity } : null;
  const submit = async value => {
    document.activeElement = { closest: selector => selector.includes('#run-inputs'), blur: () => { field().onChange(value); renderApp(); } };
    findProps(harness.rendered, el => el.props?.id === 'run-inputs').onSubmit({ preventDefault() {} });
    await flush();
  };
  expect(field().value).toBe(1);
  await submit(undefined);
  expect(harness.calls.some(([op]) => op === 'run')).toBe(false);
  expect(reportValidity).toHaveBeenCalledOnce();
  await submit(2);
  expect(harness.calls.filter(([op]) => op === 'run')).toEqual([['run', 'w', { count: 2 }, 'w', 'v1']]);
});
