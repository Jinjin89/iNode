import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Runs } from './Runs';
import { call } from './client';

const hooks = vi.hoisted(() => ({}));
vi.mock('./ui', () => ({
  owner: () => hooks.dialog,
  useReply: (operation, args, receive, fail, retry) => { hooks.reply = { operation, receive, retry }; },
  useShortcuts: (keys, own) => { hooks.keys = keys; hooks.own = own; },
}));
vi.mock('./client', () => ({
  op: { runs: 'runs', 'runs stop': 'runs stop', 'runs again': 'runs again', 'runs remove': 'runs remove' },
  call: vi.fn(async function* (op) { if (op === 'runs again') yield 'new-id'; }),
}));
vi.mock('react', async original => {
  const react = await original();
  const slot = initial => {
    const index = hooks.index++;
    if (!(index in hooks.slots)) hooks.slots[index] = initial();
    return [hooks.slots[index], next => { hooks.slots[index] = typeof next === 'function' ? next(hooks.slots[index]) : next; }];
  };
  return { ...react,
    useState: initial => hooks.active ? slot(typeof initial === 'function' ? initial : () => initial) : react.useState(initial),
    useRef: initial => hooks.active ? slot(() => ({ current: initial }))[0] : react.useRef(initial),
    useCallback: (fn, deps) => hooks.active ? fn : react.useCallback(fn, deps),
    useEffect: (fn, deps) => {
      if (!hooks.active) return react.useEffect(fn, deps);
      const [last, save] = slot(() => ({}));
      if (!last.deps || deps.some((value, i) => value !== last.deps[i])) {
        last.cleanup?.();
        save({ deps, cleanup: fn() });
      }
    },
  };
});

const old = '2020-01-01T00:00:00Z';
const fixture = [
  { id: 'r1', node: 'welcome', step: 'join', state: 'done', created: old, error: 'not a failure' },
  { id: 'r2', node: 'welcome', state: 'running', trigger: 'daily', unsaved: true, created: old },
  { id: 'r3', node: 'welcome', state: 'waiting', trigger: 'daily', created: old },
  { id: 'r4', node: 'welcome', state: 'failed', trigger: 'daily', created: old, error: 'Network unavailable' },
  { id: 'r5', node: 'other', state: 'interrupted', created: old, error: 'Power loss', unsaved: true, source: { run: 'previous', step: 'fetch' } },
];
const empty = { node: '', state: '', trigger: '' };
const showRun = vi.fn(), ask = vi.fn(), perform = vi.fn(fn => fn());
beforeEach(() => {
  hooks.slots = [];
  hooks.dialog = null;
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

function mount(props = {}, data = fixture) {
  const render = (updates = {}) => {
    hooks.index = 0;
    hooks.active = true;
    try { return Runs({ showRun, ask, perform, fail: vi.fn(), ...props, ...updates }); }
    finally { hooks.active = false; }
  };
  render();
  hooks.reply.receive(data);
  return render;
}
function find(node, match) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
  } else if (match(node)) return node.props;
  else return find(node.props?.children, match);
}
const button = (tree, label) => find(tree, el => el.type === 'button' && renderToStaticMarkup(el.props.children).replaceAll('&amp;', '&') === label);
const labelled = (tree, label) => find(tree, el => el.props?.['aria-label'] === label);
const row = (tree, id) => find(tree, el => el.props?.className?.split(' ').includes('run-row') && el.key === id);

it.each(['Remove run bad', 'Current filter (1)'])('shows corrupt records without navigation or retry and allows %s', async action => {
  const render = mount({}, [{ id: 'bad', node: '', state: 'corrupt', error: 'Invalid run data' }]);
  const tree = render(), html = renderToStaticMarkup(tree);
  expect(html).toContain('class="state corrupt">corrupt');
  expect(html).toContain('Corrupt run record · bad');
  expect(html).toContain('class="run-error-line" title="Invalid run data">Invalid run data');
  expect(row(tree, 'bad').onClick).toBeUndefined();
  expect(labelled(tree, 'Run again')).toBeUndefined();
  expect(labelled(tree, 'Filter by workflow')).toBeUndefined();
  expect(button(tree, 'All 1')['aria-pressed']).toBe(true);
  button(tree, 'Failed 1').onClick();
  expect(find(render(), el => el.key === 'date:earlier')).toBeDefined();
  button(render(), 'Workflow').onClick();
  expect(renderToStaticMarkup(render())).toContain('Corrupt run records');
  if (action.startsWith('Remove')) labelled(render(), action).onClick();
  else {
    button(render(), 'Clean up…').onClick();
    button(render(), action).onClick();
  }
  await ask.mock.lastCall[3]();
  expect(call).toHaveBeenCalledExactlyOnceWith('runs remove', ['bad']);
  expect(row(render(), 'bad')).toBeUndefined();
});

it('does not link to a corrupt source from a derived run', () => {
  const render = mount({}, [fixture[4], { id: 'previous', state: 'corrupt', node: '', error: 'Malformed' }]);
  expect(renderToStaticMarkup(render())).toContain('From fetch (corrupt)');
  expect(button(render(), 'From fetch')).toBeUndefined();
});

it('groups active runs first, folds earlier runs and keeps partial steps out of workflow filter options', () => {
  const render = mount(), tree = render(), html = renderToStaticMarkup(tree);
  expect(html).toMatch(/Active<\/span>.*Earlier<\/span>/);
  expect(find(tree, el => el.key === 'date:earlier').open).toBe(false);
  expect(html).toContain('welcome · join');
  expect(html).toContain('To step');
  expect(html).toContain('Unsaved');
  expect(html.match(/From fetch/g)).toHaveLength(1);
  expect(html).toContain('title="Removed source run previous">From fetch (removed)</span>');
  expect(button(tree, 'From fetch')).toBeUndefined();
  expect(row(tree, 'r1').className).toBe('run-row');
  for (const id of ['r2', 'r3']) expect(row(tree, id).className).toBe('run-row is-active');
  expect(html).toContain('⚡ daily');
  expect(html).not.toContain('>r1<');
  expect(html).toContain(' · r1"');
  expect(html).toContain('Network unavailable');
  expect(html).toContain('Power loss');
  expect(html).not.toContain('not a failure');
  const select = labelled(tree, 'Filter by workflow');
  expect(renderToStaticMarkup(select.children)).toContain('<option>welcome</option>');
  expect(renderToStaticMarkup(select.children)).not.toContain('join');
  button(tree, 'Workflow').onClick();
  expect(renderToStaticMarkup(render())).toMatch(/welcome<\/span><span class="group-count">4<\/span><span class="state done">done/);
  button(render(), 'Date').onClick();
  expect(button(render(), 'Date')['aria-pressed']).toBe(true);
});

it('counts groups before filtering by state and keeps selected filters clearable after deletion', () => {
  const filters = { node: 'welcome', state: 'active', trigger: 'daily' };
  const onFiltersChange = vi.fn(), render = mount({ filters, onFiltersChange }), tree = render();
  expect(renderToStaticMarkup(tree)).toContain('live-dot');
  expect(row(tree, 'r2')).toBeDefined();
  expect(row(tree, 'r3')).toBeDefined();
  expect(row(tree, 'r4')).toBeUndefined();
  for (const [label, state] of [['All 3', ''], ['Active 2', 'active'], ['Failed 1', 'failed'], ['Done 0', 'done']]) {
    const pill = find(tree, el => el.type === 'button' && [].concat(el.props.children).filter(v => typeof v !== 'object' && v !== false).join('') === label);
    expect(pill['aria-pressed']).toBe(state === filters.state);
    pill.onClick();
    expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, state });
  }
  button(tree, 'Trigger: daily ×').onClick();
  expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, trigger: '' });
  hooks.reply.receive([]);
  const none = render();
  expect(renderToStaticMarkup(none)).toContain('No runs match');
  labelled(none, 'Filter by workflow').onChange({ target: { value: '' } });
  expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, node: '' });
  button(none, 'Clear filters').onClick();
  expect(onFiltersChange).toHaveBeenLastCalledWith(empty);
  expect(labelled(render({ filters: empty }), 'Filter by workflow')).toBeUndefined();
});

it('opens run and source links separately and distinguishes stopping, canceling and running again', async () => {
  const render = mount({}, [...fixture, { id: 'previous', node: 'welcome', state: 'done' }]), tree = render();
  row(tree, 'r1').onClick();
  expect(showRun).toHaveBeenLastCalledWith('r1');
  const stopPropagation = vi.fn();
  const filtered = render({ filters: { ...empty, node: 'other' } });
  expect(row(filtered, 'previous')).toBeUndefined();
  const origin = button(filtered, 'From fetch');
  expect(origin.title).toBe('Source run previous / fetch');
  origin.onClick({ stopPropagation });
  expect(stopPropagation).toHaveBeenCalledOnce();
  expect(showRun).toHaveBeenLastCalledWith('previous');
  expect(labelled(tree, 'Remove run r3')).toBeUndefined();
  expect(button(render({ pending: ['run:r2'] }), 'Stop').disabled).toBe(true);
  await button(tree, 'Stop').onClick();
  await button(tree, 'Cancel waiting event').onClick();
  await labelled(row(tree, 'r1').children, 'Run again').onClick();
  expect(call.mock.calls).toEqual([['runs stop', 'r2'], ['runs stop', 'r3'], ['runs again', 'r1']]);
  expect(showRun).toHaveBeenLastCalledWith('new-id');
});

it.each(['leave', 'open', 'again'])('ignores a delayed Run again after another navigation action (%s)', async action => {
  const reply = Promise.withResolvers();
  call.mockImplementationOnce(async function* () { yield reply.promise; });
  const tree = mount()();
  const again = id => labelled(row(tree, id).children, 'Run again').onClick();
  const pending = again('r1');
  if (action === 'leave') hooks.slots.forEach(slot => slot?.cleanup?.());
  if (action === 'open') row(tree, 'r2').onClick();
  if (action === 'again') await again('r4');
  reply.resolve('late-id');
  await pending;
  expect(showRun.mock.calls).toEqual(action === 'leave' ? [] : [[action === 'open' ? 'r2' : 'new-id']]);
});

it.each([
  ['Unsaved & partial (2)', ['r1', 'r5']],
  ['Older than 7 days (3)', ['r1', 'r4', 'r5']],
  ['Current filter (1)', ['r4']],
  ['Remove run r1', ['r1']],
])('freezes terminal IDs before confirming %s and ignores delayed list replies', async (label, ids) => {
  const render = mount({ filters: { ...empty, node: 'welcome' } });
  button(render(), 'Workflow').onClick();
  if (label.startsWith('Remove')) labelled(render(), label).onClick();
  else {
    button(render({ filters: { ...empty, trigger: 'daily' } }), 'Clean up…').onClick();
    button(render({ filters: { ...empty, trigger: 'daily' } }), label).onClick();
  }
  const [title, message, , confirm] = ask.mock.lastCall;
  expect(title).toContain('Remove ' + ids.length + ' finished run');
  expect(message).toContain('Stored files are kept.');
  expect(call).not.toHaveBeenCalled();
  const previous = hooks.reply.receive;
  previous([...fixture, { ...fixture[3], id: 'arrived' }]);
  render();
  await confirm();
  expect(call).toHaveBeenCalledWith('runs remove', ids);
  expect(perform).toHaveBeenCalledWith(expect.any(Function), 'runs remove');
  previous(fixture);
  const next = render();
  for (const id of ids) expect(row(next, id)).toBeUndefined();
  expect(row(next, 'arrived')).toBeDefined();
  expect(row(next, 'r3')).toBeDefined();
  render({ runsRevision: 'new' });
  hooks.reply.receive([...fixture.filter(run => !ids.includes(run.id)), { ...fixture[3], id: 'trailing' }]);
  const refreshed = render({ runsRevision: 'new' });
  expect(row(refreshed, 'trailing')).toBeDefined();
  for (const id of ids) expect(row(refreshed, id)).toBeUndefined();
});

it('prioritizes the cleanup menu on Escape, respects dialogs and retries failed reads', () => {
  const listen = vi.spyOn(document, 'addEventListener');
  const onFiltersChange = vi.fn(), render = mount({ filters: { ...empty, state: 'active' }, onFiltersChange });
  const tree = render(), focus = vi.fn();
  labelled(tree, 'Filter by workflow').ref.current = { focus };
  hooks.keys.find();
  expect(focus).toHaveBeenCalledOnce();
  expect(hooks.own({ isComposing: true })).toBe(false);
  hooks.dialog = {};
  expect(hooks.own({})).toBe(false);
  hooks.dialog = null;
  button(tree, 'Clean up…').onClick();
  expect(button(render(), 'Current filter (0)').disabled).toBe(true);
  hooks.keys.close();
  expect(onFiltersChange).not.toHaveBeenCalled();
  expect(button(render(), 'Clean up…')['aria-expanded']).toBe(false);
  hooks.keys.close();
  expect(onFiltersChange).toHaveBeenCalledWith(empty);
  button(render(), 'Clean up…').onClick();
  render();
  document.dispatchEvent(new Event('pointerdown'));
  expect(button(render(), 'Clean up…')['aria-expanded']).toBe(false);
  expect(listen).not.toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  expect(hooks.reply).toMatchObject({ operation: 'runs', retry: true });
});
