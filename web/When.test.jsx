import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { When, triggerDraft } from './When';
import { Field, Messages } from './Canvas';
import { emptyReport } from './model';
import { call } from './client';

const hooks = vi.hoisted(() => ({ slots: [] }));
vi.mock('react', async original => {
  const useState = initial => {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    hooks.setters[i] ??= next => { hooks.slots[i] = typeof next === 'function' ? next(hooks.slots[i]) : next; };
    return [hooks.slots[i], hooks.setters[i]];
  };
  const useMemo = (fn, deps) => {
    const [prev, save] = useState(null);
    if (prev && deps.every((dep, i) => dep === prev.deps[i])) return prev.value;
    const value = fn();
    save({ value, deps });
    return value;
  };
  return { ...await original(), useState, useMemo, useRef: current => useState({ current })[0],
    useCallback: (fn, deps) => useMemo(() => fn, deps), useLayoutEffect: () => {}, useEffect: (fn, deps) => {
      const [prev, save] = useState(null);
      if (!prev || deps.some((dep, i) => dep !== prev.deps[i])) hooks.effects.push(() => {
        prev?.cleanup?.();
        save({ deps, cleanup: fn() });
      });
    } };
});
vi.mock('./client', () => ({ op: { check: 'check', 'trigger list': 'trigger list', 'trigger save': 'trigger save', 'trigger clear': 'trigger clear', 'trigger remove': 'trigger remove', 'trigger add': 'trigger add' }, call: vi.fn() }));
vi.mock('./Canvas', async original => ({
  useCheckDelay: (await original()).useCheckDelay,
  Field: () => null, Messages: () => null,
  useProposal: (await original()).useProposal,
}));
vi.mock('./ui', () => ({
  useShortcuts: () => {},
  useReply: (op, [draft], receive, fail) => {
    if (op === 'trigger list') hooks.rows = receive;
    if (op === 'check') { hooks.check = { draft, receive, fail }; hooks.requests.push(draft); }
  },
}));
beforeEach(() => {
  hooks.slots = [];
  hooks.setters = [];
  hooks.requests = [];
  call.mockReset();
  vi.stubGlobal('document', { activeElement: null });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function render(props) {
  hooks.index = 0;
  hooks.effects = [];
  const tree = When(props);
  for (const effect of hooks.effects) effect();
  return tree;
}

function find(tree, match) {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const result = find(child, match);
      if (result) return result;
    }
  } else if (tree?.props) return match(tree) ? tree.props : find(tree.props.children, match);
}

it('reuses a proposal report only for the accepted document and revision', async () => {
  let draft = triggerDraft('send');
  draft.steps.event.use = 'timer';
  const catalog = [{ name: 'timer', outputs: { subject: 'text' } }, { name: 'send', inputs: { subject: 'text' } }];
  const draw = revision => render({ draft, setDraft: update => { draft = update(draft); }, catalog, composerOpen: true, revision });
  const path = ['steps', 'run', 'in', 'subject'];
  call.mockImplementationOnce(async function* () {
    yield { ...emptyReport, references: [{ path, from: ['event', 'subject'] }] };
  });
  const select = find(draw('one'), el => el.props['aria-label'] === 'Use event data for subject');
  select.onChange({ target: { value: 'subject' } });
  await vi.waitFor(() => expect(draft.steps.run.in.subject).toBe('=event.subject'));
  expect(call).toHaveBeenCalledExactlyOnceWith('check', draft);
  draw('one');
  expect(hooks.requests).toHaveLength(1);
  draw('two');
  expect(hooks.requests).toHaveLength(2);
});

it.each(['timer', 'blur', 'submit', 'structure'])('debounces trigger notes with the full draft and flushes on %s', mode => {
  vi.useFakeTimers();
  let draft = triggerDraft('send');
  draft.steps.event.use = 'timer';
  const draw = () => render({ draft, setDraft: next => { draft = next; }, composerOpen: true, catalog: [] });
  const note = tree => find(tree, el => el.props['aria-label'] === 'Trigger note');
  draw();
  hooks.check.receive(emptyReport);
  note(draw()).onChange({ target: { value: 'a' } });
  const first = draw();
  vi.advanceTimersByTime(160);
  note(first).onChange({ target: { value: 'ab' } });
  const second = draw();
  vi.advanceTimersByTime(200);
  expect(hooks.requests).toHaveLength(1);
  if (mode === 'timer') vi.advanceTimersByTime(50);
  if (mode === 'blur') note(second).onBlur();
  if (mode === 'submit') find(second, el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: {} });
  if (mode === 'structure') find(second, el => el.props['aria-label'] === 'Node to run').onChange({ target: { value: 'other' } });
  draw();
  expect(hooks.requests).toHaveLength(2);
  expect(hooks.requests[1]).toEqual(draft);
  expect(draft.doc).toBe('ab');
});

it.each(['catalog refresh', 'explicit retry'])('disarms a failed trigger submission before %s', async mode => {
  vi.useFakeTimers();
  let draft = triggerDraft('send');
  draft.steps.event.use = 'timer';
  const fail = vi.fn(), perform = vi.fn(fn => fn());
  const draw = (revision = 'one') => render({ draft, setDraft: next => { draft = next; }, composerOpen: true,
    catalog: [], revision, fail, perform, onFinished: vi.fn() });
  const submit = tree => find(tree, el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  call.mockImplementation(async function* () { yield null; });
  draw();
  hooks.check.receive(emptyReport);
  find(draw(), el => el.props['aria-label'] === 'Trigger note').onChange({ target: { value: 'Send the report' } });
  submit(draw());
  draw();
  expect(hooks.requests).toHaveLength(2);
  hooks.check.fail('');
  hooks.check.fail('Check failed');
  expect(fail).toHaveBeenLastCalledWith('Check failed');
  const tree = draw();
  expect(hooks.requests).toHaveLength(2);
  expect(find(tree, el => el.props.type === 'submit').disabled).toBeFalsy();
  const retry = mode === 'explicit retry';
  if (retry) submit(tree);
  const revision = retry ? 'one' : 'two';
  draw(revision);
  expect(hooks.requests).toHaveLength(3);
  expect(hooks.check.draft).toBe(draft);
  expect(perform).not.toHaveBeenCalled();
  hooks.check.fail('');
  hooks.check.receive(emptyReport);
  draw(revision);
  if (retry) {
    expect(call).toHaveBeenCalledExactlyOnceWith('trigger add', draft);
    await perform.mock.results[0].value;
  } else {
    expect(perform).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  }
});

it('keeps files in Run without you and blocks a missing file at its port until replaced', () => {
  const file = { $file: 'abc', name: 'invoice.pdf', size: 20 };
  const preset = { id: 1, node: 'send', inputs: { attachment: file, subject: '=literal', count: 2 } };
  const catalog = [{ name: 'timer', trigger: true }, { name: 'send', inputs: { attachment: 'file', subject: 'text', count: 'number' } }];
  const perform = vi.fn();
  const draw = () => render({ preset, catalog, perform });
  draw();
  find(draw(), el => el.props['aria-label'] === 'Trigger kind').onChange({ target: { value: 'timer' } });
  draw();
  const values = hooks.check.draft.steps.run.in;
  expect(values).toEqual({ attachment: file, subject: '==literal', count: 2 });
  expect(values.attachment).not.toBe(file);
  const problem = { step: '(inline)/run', input: 'attachment', message: 'Stored file was not found' };
  hooks.check.receive({ ...emptyReport, problems: [problem] });
  const tree = draw();
  const port = find(tree, el => el.props.className === 'port' && find(el.props.children, child => child.type === Field && child.props.label === 'attachment'));
  expect(find(port.children, el => el.type === Messages).items).toEqual([problem]);
  const add = tree => find(tree, el => el.props.type === 'submit');
  expect(add(tree).disabled).toBe(true);
  find(tree, el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  draw();
  expect(perform).not.toHaveBeenCalled();
  find(port.children, el => el.type === Field).onChange({ ...file, $file: 'replacement' });
  draw();
  expect(hooks.check.draft.steps.run.in.attachment.$file).toBe('replacement');
  hooks.check.receive(emptyReport);
  expect(add(draw()).disabled).toBeFalsy();
});

const action = (tree, label) => find(tree, el => el.type === 'button' && el.props.children === label);

it.each(['saved', 'conflict'])('edits an Off trigger against the version originally loaded (%s)', async result => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const row = { name: 'daily', version: 'v1', workflow, state: 'off', waiting: 2 };
  const ask = vi.fn(), fail = vi.fn();
  const perform = vi.fn(fn => fn().catch(error => fail(error.message)));
  const draw = (props = {}) => render({ catalog: [], ask, perform, fail, ...props });
  const form = () => find(draw(), el => el.type === 'form');
  draw();
  hooks.rows([{ ...row, state: 'on' }]);
  expect(action(draw(), 'Edit')).toMatchObject({ disabled: true, title: 'Turn off to edit' });
  hooks.rows([row]);
  action(draw(), 'Edit').onClick();
  const composer = form();
  expect(find(composer.children, el => el.type === 'strong').children.join('')).toBe('Editing daily');
  expect(hooks.check.draft).toEqual(workflow);
  expect(hooks.check.draft).not.toBe(workflow);
  hooks.rows([{ ...row, waiting: 3, version: 'v2' }]);
  expect(find(form().children, el => el.props.className === 'waiting-pill').children[0]).toBe(3);
  action(form().children, 'Clear').onClick();
  expect(ask.mock.lastCall[2]).toBe('Clear waiting');
  call.mockImplementationOnce(async function* () {});
  await ask.mock.lastCall[3]();
  expect(call).toHaveBeenCalledWith('trigger clear', 'daily');
  find(form().children, el => el.props['aria-label'] === 'Trigger note').onChange({ target: { value: 'Daily' } });
  expect(action(draw({ pending: ['trigger save'] }), 'Saving…').disabled).toBe(true);
  hooks.rows([{ ...row, state: 'on' }]);
  expect(action(draw(), 'Save trigger').disabled).toBe(true);
  hooks.rows([row]);
  call.mockImplementationOnce(async function* () {
    if (result === 'conflict') throw Object.assign(new Error('changed on disk'), { kind: 'conflict' });
    yield { ...row, version: 'v3' };
  });
  form().onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  draw();
  hooks.check.receive(emptyReport);
  draw();
  const previous = hooks.rows;
  await perform.mock.results.at(-1).value;
  expect(call).toHaveBeenLastCalledWith('trigger save', 'daily', 'v1', { ...workflow, doc: 'Daily' });
  if (result === 'conflict') {
    expect(fail).toHaveBeenCalledWith('changed on disk');
    expect(action(draw(), 'Save trigger')).toBeTruthy();
    expect(hooks.rows).not.toBe(previous);
    action(draw(), 'Cancel').onClick();
    expect(ask.mock.lastCall[2]).toBe('Discard changes');
    ask.mock.lastCall[3]();
  }
  expect(form()).toBeUndefined();
  action(draw(), '+ New trigger').onClick();
  expect(action(draw(), 'Add trigger')).toBeTruthy();
});

it('requires confirmation before replacing a note with a trigger edit', () => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const ask = vi.fn();
  const draw = () => render({ catalog: [], ask });
  draw();
  hooks.rows([]);
  const note = () => find(draw(), el => el.props['aria-label'] === 'Trigger note');
  note().onChange({ target: { value: 'Unsaved' } });
  hooks.rows([{ name: 'daily', version: 'v1', workflow, state: 'off' }]);
  action(draw(), 'Edit').onClick();
  expect(note().value).toBe('Unsaved');
  expect(ask.mock.lastCall[2]).toBe('Edit');
  ask.mock.lastCall[3]();
  expect(action(draw(), 'Save trigger')).toBeTruthy();
});

it('updates the trigger list on run pushes without rechecking the current draft', () => {
  const draw = (revision, runsRevision) => render({ catalog: [], composerOpen: true, revision, runsRevision });
  draw('v1', '1');
  const first = hooks.rows;
  hooks.check.receive(emptyReport);
  draw('v1', '1');
  expect(hooks.rows).toBe(first);
  draw('v1', '2');
  const second = hooks.rows;
  expect(second).not.toBe(first);
  expect(hooks.requests).toHaveLength(1);
  draw('v2', '2');
  expect(hooks.rows).not.toBe(second);
  expect(hooks.requests).toHaveLength(2);
});

it.each(['typing', 'reopened'])('handles a delayed trigger save while the editor is %s', async mode => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const row = { name: 'daily', version: 'v1', workflow, state: 'off' };
  const delayed = Promise.withResolvers();
  const perform = vi.fn(fn => fn()), ask = vi.fn(), fail = vi.fn();
  const draw = () => render({ catalog: [], perform, ask, fail });
  const note = () => find(draw(), el => el.props['aria-label'] === 'Trigger note');
  const submit = () => {
    find(draw(), el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
    draw();
    hooks.check.receive(emptyReport);
    draw();
    return perform.mock.results.at(-1).value;
  };
  draw();
  hooks.rows([row]);
  action(draw(), 'Edit').onClick();
  note().onChange({ target: { value: 'First ' } });
  call.mockImplementationOnce(async function* () { yield delayed.promise; }).mockImplementationOnce(async function* () {});
  const pending = submit();
  expect(call).toHaveBeenLastCalledWith('trigger save', 'daily', 'v1', { ...workflow, doc: 'First ' });
  if (mode === 'reopened') {
    action(draw(), 'Cancel').onClick();
    ask.mock.lastCall[3]();
    hooks.rows([{ ...row, version: 'v3' }]);
    action(draw(), 'Edit').onClick();
  }
  note().onChange({ target: { value: 'Second' } });
  expect(note().value).toBe('Second');
  const before = hooks.rows;
  delayed.resolve({ ...row, version: 'v2', workflow: { ...workflow, doc: 'First' } });
  await pending;
  expect(note().value).toBe('Second');
  expect(hooks.rows).not.toBe(before);
  await submit();
  expect(call).toHaveBeenLastCalledWith('trigger save', 'daily', mode === 'typing' ? 'v2' : 'v3', { ...workflow, doc: 'Second' });
});

it('hides a removed trigger until a post-removal list can show a new trigger with the same name', async () => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const ask = vi.fn(), perform = fn => fn();
  const draw = () => render({ catalog: [], ask, perform });
  draw();
  const row = { name: 'daily', version: 'v1', workflow, state: 'off' };
  hooks.rows([row]);
  action(draw(), 'Edit').onClick();
  expect(action(draw(), 'Save trigger')).toBeTruthy();
  action(draw(), 'Remove').onClick();
  const before = hooks.rows;
  call.mockImplementationOnce(async function* () {});
  await ask.mock.lastCall[3]();
  expect(call).toHaveBeenCalledExactlyOnceWith('trigger remove', 'daily');
  expect(find(draw(), el => el.type === 'form')).toBeUndefined();
  expect(action(draw(), 'Edit')).toBeUndefined();
  const after = hooks.rows;
  expect(after).not.toBe(before);
  before([row]);
  expect(action(draw(), 'Edit')).toBeUndefined();
  after([{ ...row, version: 'v2', workflow: { ...workflow, doc: 'Recreated' } }]);
  before([]);
  expect(find(draw(), el => el.type === 'strong' && el.props.children === 'Recreated')).toBeTruthy();
  expect(action(draw(), 'Edit').disabled).toBe(false);
  action(draw(), '+ New trigger').onClick();
  expect(action(draw(), 'Add trigger')).toBeTruthy();
});

it.each(['another trigger', 'a new draft'])('locks only the trigger being removed and preserves edits to %s', async destination => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const delayed = Promise.withResolvers();
  const ask = vi.fn(), perform = vi.fn(fn => fn());
  const draw = (pending = []) => render({ catalog: [], ask, perform, pending });
  const card = (tree, name) => find(tree, el => el.type === 'li' && el.key === name).children;
  const note = tree => find(tree, el => el.props['aria-label'] === 'Trigger note');
  draw();
  hooks.rows(['a', 'b'].map(name => ({ name, version: 'v1', workflow, state: 'off' })));
  action(card(draw(), 'a'), 'Edit').onClick();
  action(card(draw(), 'a'), 'Remove').onClick();
  call.mockImplementationOnce(async function* () { await delayed.promise; });
  const removal = ask.mock.lastCall[3]();
  expect(perform).toHaveBeenCalledWith(expect.any(Function), 'trigger remove:a');
  const pending = ['trigger remove:a'];
  const locked = draw(pending);
  expect(note(locked).disabled).toBe(true);
  expect(find(locked, el => el.type === 'fieldset').disabled).toBe(true);
  expect(action(locked, 'Save trigger').disabled).toBe(true);
  expect(action(card(locked, 'a'), 'Edit').disabled).toBe(true);
  expect(action(card(locked, 'b'), 'Edit').disabled).toBe(false);
  if (destination === 'another trigger') {
    action(card(locked, 'b'), 'Edit').onClick();
    expect(action(draw(pending), 'Save trigger').disabled).toBeFalsy();
  } else {
    action(locked, 'Cancel').onClick();
    action(draw(pending), '+ New trigger').onClick();
  }
  const next = draw(pending);
  expect(note(next).disabled).toBe(false);
  expect(find(next, el => el.type === 'fieldset').disabled).toBe(false);
  note(next).onChange({ target: { value: 'Keep this note' } });
  expect(note(draw(pending)).value).toBe('Keep this note');
  delayed.resolve();
  await removal;
  expect(note(draw()).value).toBe('Keep this note');
});

it.each(['', 'trigger changed on disk', 'Failed to fetch'])('recovers a trigger list failure without clearing a later error (%s)', async newer => {
  vi.useFakeTimers();
  const { useReply, useErrorMessage } = await vi.importActual('./ui');
  const receive = vi.fn();
  call.mockImplementationOnce(async function* () { throw new Error('Failed to fetch'); })
    .mockImplementationOnce(async function* () { yield []; });
  const draw = () => {
    hooks.index = 0;
    hooks.effects = [];
    const [alert, fail] = useErrorMessage();
    useReply('trigger list', [], receive, fail, true);
    for (const effect of hooks.effects) effect();
    return { alert, fail };
  };
  draw();
  await vi.advanceTimersByTimeAsync(1499);
  expect(draw().alert).toBe('Failed to fetch');
  if (newer) draw().fail(newer);
  await vi.advanceTimersByTimeAsync(1);
  expect(receive).toHaveBeenCalledExactlyOnceWith([]);
  expect(draw().alert).toBe(newer);
});

it('refreshes after adding without showing a stale empty trigger list', async () => {
  const workflow = triggerDraft('send');
  workflow.steps.event.use = 'timer';
  const perform = vi.fn(fn => fn());
  const draw = () => render({ catalog: [], perform });
  draw();
  hooks.rows([]);
  const before = hooks.rows;
  for (const [label, value] of [['Trigger kind', 'timer'], ['Node to run', 'send']]) {
    find(draw(), el => el.props['aria-label'] === label).onChange({ target: { value } });
  }
  draw();
  hooks.check.receive(emptyReport);
  call.mockImplementationOnce(async function* () { yield 'daily'; });
  find(draw(), el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  draw();
  await perform.mock.results[0].value;
  expect(call).toHaveBeenCalledWith('trigger add', workflow);
  expect(find(draw(), el => el.props.className === 'empty-state')).toBeUndefined();
  expect(hooks.rows).not.toBe(before);
});
