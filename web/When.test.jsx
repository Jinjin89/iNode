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
    return [hooks.slots[i], next => { hooks.slots[i] = typeof next === 'function' ? next(hooks.slots[i]) : next; }];
  };
  const useMemo = (fn, deps) => {
    const [prev, save] = useState(null);
    if (prev && deps.every((dep, i) => dep === prev.deps[i])) return prev.value;
    const value = fn();
    save({ value, deps });
    return value;
  };
  return { ...await original(), useState, useMemo, useRef: current => useState({ current })[0],
    useCallback: fn => fn, useLayoutEffect: () => {}, useEffect: (fn, deps) => {
      const [prev, save] = useState(null);
      if (!prev || deps.some((dep, i) => dep !== prev.deps[i])) hooks.effects.push(() => {
        prev?.cleanup?.();
        save({ deps, cleanup: fn() });
      });
    } };
});
vi.mock('./client', () => ({ op: { check: 'check', 'trigger add': 'trigger add' }, call: vi.fn() }));
vi.mock('./Canvas', async original => ({
  useCheckDelay: (await original()).useCheckDelay,
  Field: () => null, Messages: () => null, useShortcuts: () => {},
  useProposal: (await original()).useProposal,
  useReply: (op, [draft], receive, fail) => { if (op === 'check') { hooks.check = { draft, receive, fail }; hooks.requests.push(draft); } },
}));
beforeEach(() => {
  hooks.slots = [];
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
    catalog: [], revision, fail, perform, onAdded: vi.fn() });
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
