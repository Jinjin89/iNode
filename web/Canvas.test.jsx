import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { getNodesBounds, getViewportForBounds, ReactFlow } from '@xyflow/react';
import { Canvas, Field, hasUnwiredOutputs, useProposal } from './Canvas';
import { Icon } from './Icon';
import { NodeList } from './NodeList';
import { DiagnosticAction, Dialog, useReply, addSecretName, removeSecretName, invalidateSecrets } from './ui';
import { NewSecretDialog, Secrets } from './Secrets';
import { Value } from './Value';
import { call } from './client';
import { boundaryCardNodeId, boundaryCards, cardGeometry, content, emptyReport, handle, set } from './model';

const getInternalNode = vi.hoisted(() => vi.fn());
const setViewport = vi.hoisted(() => vi.fn());
const nodeLookup = vi.hoisted(() => new Map());
vi.mock('./client', () => ({ op: { 'secret list': 'secret list', fits: 'fits', check: 'check', show: 'show' }, call: vi.fn() }));
vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal(), useUpdateNodeInternals: () => () => {}, useReactFlow: () => ({ getInternalNode, setViewport, screenToFlowPosition: point => point }), useKeyPress: () => false,
  Handle: ({ id, style }) => <i data-handle={id} style={style} />,
  useStore: read => read({ width: 1000, height: 700, nodeLookup, transform: [0, 0, 1] }),
}));

// Drive event handlers on one component at a time. Render its children with React's server renderer.
let active;
vi.mock('react', async importOriginal => {
  const react = await importOriginal();
  const slot = initial => {
    const { slots } = active, index = active.index++;
    if (!(index in slots)) slots[index] = initial();
    return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }];
  };
  return {
    ...react,
    useState: value => active ? slot(typeof value === 'function' ? value : () => value) : react.useState(value),
    useMemo: (fn, deps) => {
      if (!active) return react.useMemo(fn, deps);
      const [previous, remember] = slot(() => null);
      if (previous && deps?.every((value, i) => Object.is(value, previous.deps[i]))) return previous.value;
      const value = fn();
      remember({ deps, value });
      return value;
    },
    useRef: value => active ? slot(() => ({ current: value }))[0] : react.useRef(value),
    useCallback: (fn, deps) => active ? fn : react.useCallback(fn, deps),
    useId: () => active ? 'picker' : react.useId(),
    useSyncExternalStore: () => null,
    useLayoutEffect: (effect, deps) => {
      if (!active || !deps) return; // Skip canvas geometry measurements.
      const [previous, remember] = slot(() => null);
      if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
        remember(deps);
        active.layout.push(effect);
      }
    },
    useEffect: (effect, deps) => {
      if (!active) return react.useEffect(effect, deps);
      active.effects.push({ effect, deps });
      if (deps?.[0] === 'fits' && !active.started) { active.start = effect; active.started = true; }
    },
  };
});

function mount({ type, props }) {
  const state = { slots: [] };
  const render = (updates = {}) => {
    state.index = 0;
    state.layout = [];
    state.effects = [];
    active = state;
    try {
      const tree = type({ ...props, ...updates });
      for (const effect of state.layout) effect();
      state.start?.();
      state.start = null;
      return tree;
    } finally { active = undefined; }
  };
  render.runEffects = match => state.effects.filter(({ deps }) => match(deps)).map(({ effect }) => effect());
  return render;
}

function find(tree, test) {
  if (!tree || typeof tree !== 'object') return;
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = find(child, test);
      if (found) return found;
    }
  } else if (test(tree)) return tree;
  else return find(tree.props?.children, test);
}

const button = (tree, text) => find(tree, element => element.type === 'button' && element.props.children === text);
const secret = { kind: 'secret', type: 'secret' };
const plugins = [{ name: 'openai', origin: 'starter', doc: 'Chat models', source: 'starter:openai', installed: false }];
afterEach(() => { invalidateSecrets(); nodeLookup.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('keeps a portal form submit inside the dialog even when the React parent is a form', async () => {
  // Minimal DOM hosts for ReactDOM's event delegation in the Node test environment.
  class Element extends EventTarget {
    nodeType = 1;
    ownerDocument = document;
    constructor(tag) { super(); this.nodeName = this.tagName = tag.toUpperCase(); }
    appendChild(child) { this.firstChild = child; child.parentNode = this; }
    removeChild() { this.firstChild = null; }
    setAttribute() {}
    removeAttribute() {}
    showModal() {}
    close() {}
  }
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { createElement: tag => new Element(tag) }));
  document.body = new Element('body');
  const parent = vi.fn(), submit = vi.fn(event => event.preventDefault());
  const root = createRoot(new Element('div'));
  const dispatch = () => {
    const form = document.body.firstChild.firstChild;
    expect(form.nodeName).toBe('FORM');
    const event = new Event('submit', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: form });
    document.body.dispatchEvent(event);
  };
  try {
    const form = <form onSubmit={submit} />;
    await act(() => root.render(<form onSubmit={parent}>{createPortal(<dialog>{form}</dialog>, document.body)}</form>));
    dispatch();
    expect(parent).toHaveBeenCalledOnce();
    parent.mockClear();
    await act(() => root.render(<form onSubmit={parent}><Dialog label="Inline workflow">{form}</Dialog></form>));
    dispatch();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(parent).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); }
});

it('stores a secret in place, picks it immediately, and escapes names only in reference fields', () => {
  for (const references of [true, false]) {
    const change = vi.fn();
    const render = mount(<Field port={secret} revision={String(references)} onChange={change} references={references} onManageSecrets={() => {}} />);
    const field = render();
    expect(renderToStaticMarkup(field)).toContain('Manage secrets');
    button(field, '+ New secret…').props.onClick();
    const dialog = find(render(), element => element.type === NewSecretDialog);
    expect(dialog.props.existingNames).toEqual([]);
    call.mockImplementationOnce(async function* () { yield []; });
    const [cleanup] = render.runEffects(deps => deps?.[0] === String(references));
    addSecretName('=key');
    dialog.props.onCreated('=key');
    dialog.props.onClose();
    expect(change).toHaveBeenCalledWith(references ? '==key' : '=key');
    expect(renderToStaticMarkup(render())).toContain('<option>=key</option>');
    cleanup();
  }
});

it('shares a single list across fields and Secrets and merges changes during a pending read', async () => {
  const delayed = Promise.withResolvers();
  call.mockImplementationOnce(async function* () { yield delayed.promise; })
    .mockImplementationOnce(async function* () { yield ['next']; });
  const revision = 'shared';
  const fields = [1, 2].map(() => mount(<Field port={secret} revision={revision} onChange={vi.fn()} />));
  const screen = mount(<Secrets revision={revision} pending={[]} fail={vi.fn()} />);
  const consumers = [...fields, screen];
  const subscribe = key => consumers.map(render => {
    render({ revision: key });
    return render.runEffects(deps => deps?.[0] === key)[0];
  });
  const cleanup = subscribe(revision);
  expect(call).toHaveBeenCalledExactlyOnceWith('secret list');
  addSecretName('created');
  removeSecretName('removed');
  delayed.resolve(['old', 'removed']);
  await vi.waitFor(() => {
    for (const render of consumers) {
      const html = renderToStaticMarkup(render());
      expect(html).toContain('created');
      expect(html).toContain('old');
      expect(html).not.toContain('removed');
    }
  });
  cleanup.forEach(stop => stop());
  const next = subscribe('changed');
  await vi.waitFor(() => expect(renderToStaticMarkup(screen({ revision: 'changed' }))).toContain('next'));
  expect(call).toHaveBeenCalledTimes(2);
  next.forEach(stop => stop());
});

it('uses fits for box choices and distinguishes caller inputs from secrets and zero-argument calls', async () => {
  const path = ['steps', 'a', 'in', 'model'];
  const definition = { steps: { a: { use: 'agent', in: { model: 'chat' } } } };
  const catalog = [{ name: 'chat', inputs: { message: { type: 'text', kind: 'text' }, key: secret } }];
  const candidates = [
    { name: 'ask', status: 'incompatible', reason: 'Wrong output' },
    { name: 'local', status: 'ready' }, { name: 'chat', status: 'needs_fill', fill_inputs: ['key'] },
  ];
  for (const caller of [true, false]) {
    const box = caller ? { caller_inputs: ['message'], fill_inputs: ['key'] } : { accepts_zero: true, fill_inputs: ['message', 'key'] };
    call.mockImplementation(async function* () { yield { kind: 'box', box, candidates }; });
    const change = vi.fn(), expose = vi.fn(() => <button>Ask for this when run</button>);
    const render = mount(<Field port={{ type: 'node', kind: 'node' }} path={path} value={{ use: 'chat', in: { model: 'chosen' } }} workflowDefinition={definition} workflowName="mine"
      catalog={catalog} onChange={change} ownerName="agent" onExpose={expose} />);
    render();
    await vi.waitFor(() => expect(renderToStaticMarkup(render())).toContain('Fill: ' + box.fill_inputs.join(', ')));
    expect(call).toHaveBeenCalledWith('fits', definition, path, 'mine');
    expose.mockClear();
    const tree = render(), html = renderToStaticMarkup(tree);
    expect(html.includes('Supplied by agent')).toBe(caller);
    expect(html).toContain(caller ? 'Supplied when called' : 'Not filled');
    expect(html).toContain('Choose a secret');
    expect(expose).toHaveBeenCalledWith([...path, 'in', 'key'], secret, undefined);
    expect(expose).toHaveBeenCalledTimes(caller ? 2 : 3);
    const picker = mount(find(tree, el => el.props?.fits));
    find(picker(), el => el.props?.['aria-label'] === 'Node in box').props.onClick();
    const menu = picker();
    expect(renderToStaticMarkup(menu)).toMatch(/Fits here.*local.*Ready.*chat.*Fill: key.*Inline workflow.*Other nodes \(1\).*ask.*Wrong output/);
    find(menu, el => el.type === 'button' && el.props.children?.props?.node?.name === 'chat').props.onClick();
    expect(change).not.toHaveBeenCalled();
    tree.props.onDrop({ dataTransfer: { getData: () => 'ask' }, preventDefault() {}, stopPropagation() {} });
    expect(change).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(render())).toContain('Wrong output');
    button(menu, 'Inline workflow').props.onClick();
    expect(change).toHaveBeenCalledWith({ use: { inputs: {}, steps: {}, outputs: {} } });
  }
});

it('navigates fitting nodes and inline workflows without submitting or closing the containing form', () => {
  const change = vi.fn(), focus = vi.fn();
  const catalog = [{ name: 'a' }, { name: 'bad', status: 'incompatible' }, { name: 'b' }];
  const field = mount(<Field port={{ kind: 'node' }} catalog={catalog} onChange={change} />)();
  const render = mount(find(field, el => el.props?.fits));
  const trigger = find(render(), el => el.props?.className === 'box-picker-trigger');
  trigger.props.ref.current = { focus };
  const search = () => find(render(), el => el.props?.role === 'combobox').props;
  const press = key => {
    const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    if (key === 'Escape') render().props.onKeyDown(event);
    else search().onKeyDown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  };
  trigger.props.onClick();
  press('ArrowUp');
  expect(find(render(), el => el.props?.['aria-selected']).props.children).toBe('Inline workflow');
  press('ArrowDown'); press('ArrowDown');
  const selected = find(render(), el => el.props?.['aria-selected']);
  expect(selected.props.tabIndex).toBe(-1);
  expect(selected.props.id).toBe(search()['aria-activedescendant']);
  expect(selected.props.children.props.node.name).toBe('b');
  const first = find(render(), el => el.props?.role === 'option');
  const pointer = { clientX: 20, clientY: 40 };
  first.props.onPointerMove(pointer);
  expect(find(render(), el => el.props?.['aria-selected']).props.children.props.node.name).toBe('a');
  press('ArrowDown');
  first.props.onPointerMove(pointer);
  expect(search()['aria-activedescendant']).toBe(selected.props.id);
  first.props.onPointerMove({ ...pointer, clientY: 41 });
  expect(search()['aria-activedescendant']).toBe(first.props.id);
  press('ArrowDown');
  press('Enter');
  expect(change).toHaveBeenCalledWith({ use: 'b' });
  trigger.props.onClick();
  search().onChange({ target: { value: 'bad' } });
  expect(search()['aria-activedescendant']).toBeUndefined();
  press('Enter');
  focus.mockClear();
  press('Escape');
  expect(change).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
  expect(find(render(), el => el.props?.role === 'combobox')).toBeUndefined();
});

it('waits for fits before choosing with Enter', () => {
  const change = vi.fn();
  const field = mount(<Field port={{ kind: 'node' }} onChange={change} />)();
  const render = mount(find(field, el => el.props?.fits));
  byClass(render(), 'box-picker-trigger').props.onClick();
  const menu = render({ fits: { state: 'loading' } });
  const event = { key: 'Enter', preventDefault: vi.fn(), stopPropagation: vi.fn() };
  find(menu, el => el.props?.role === 'combobox').props.onKeyDown(event);
  expect(change).not.toHaveBeenCalled();
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(event.stopPropagation).toHaveBeenCalledOnce();
  button(menu, 'Inline workflow').props.onClick();
  expect(change).toHaveBeenCalledOnce();
});

it('contains modified Enter throughout an open picker and preserves native disclosure and plugin actions', () => {
  const field = mount(<Field port={{ kind: 'node' }} onChange={vi.fn()} />)();
  const render = mount(find(field, el => el.props?.fits));
  byClass(render(), 'box-picker-trigger').props.onClick();
  const picker = render();
  const press = (selector, key, modifiers) => {
    const target = { closest: query => query === selector || query === '.box-picker-menu' && selector !== '.box-picker-trigger' };
    const event = { target, key, ...modifiers, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    picker.props.onKeyDown(event);
    return event;
  };
  for (const selector of ['.box-picker-trigger', '.catalog-plugins button', 'summary', 'input']) {
    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
      const event = press(selector, 'Enter', { [modifier]: true });
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(event.stopPropagation).toHaveBeenCalledOnce();
    }
  }
  for (const key of ['Enter', ' ']) {
    const event = press('summary', key);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  }
  expect(press('.catalog-plugins button', 'Enter').preventDefault).not.toHaveBeenCalled();
});

it('reserves Enter for submit only in the run inputs form', () => {
  const field = mount(<Field port={{ kind: 'text', type: 'text' }} onChange={vi.fn()} />)();
  const input = find(field, el => el.type === 'input');
  const blur = vi.fn();
  input.props.onKeyDown({ key: 'Enter', currentTarget: { blur, form: { id: 'run-inputs' } } });
  expect(blur).not.toHaveBeenCalled();
  input.props.onKeyDown({ key: 'Enter', currentTarget: { blur, form: { id: 'other' } } });
  expect(blur).toHaveBeenCalledOnce();
  input.props.onKeyDown({ key: 'Enter', currentTarget: { blur } });
  expect(blur).toHaveBeenCalledTimes(2);
});

it('clears previous errors before a read and passes the original error alongside its message', async () => {
  const error = Object.assign(new Error('Gone'), { kind: 'not_found' });
  const fail = vi.fn();
  call.mockImplementationOnce(async function* () { throw error; });
  const render = mount({ type: () => useReply('show', [], vi.fn(), fail) });
  render();
  const [cleanup] = render.runEffects(deps => deps?.[0] === 'show');
  expect(fail).toHaveBeenCalledExactlyOnceWith('');
  await Promise.resolve();
  expect(fail).toHaveBeenLastCalledWith(error.message, error);
  cleanup();
});

it('retries only failed reads and cancels outstanding retries on unmount', async () => {
  const receive = vi.fn(), fail = vi.fn();
  const render = mount({ type: () => useReply('runs', [], receive, fail, true) });
  const transient = async function* () { throw new Error('offline'); };
  call.mockImplementationOnce(transient).mockImplementationOnce(async function* () { yield 'fresh'; }).mockImplementationOnce(transient);
  vi.useFakeTimers();
  try {
    render();
    const start = () => render.runEffects(deps => deps?.[0] === 'runs')[0];
    const cleanup = start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(receive).toHaveBeenCalledExactlyOnceWith('fresh');
    await vi.advanceTimersByTimeAsync(6000);
    expect(call).toHaveBeenCalledTimes(2);
    cleanup();
    const cancel = start();
    await vi.advanceTimersByTimeAsync(0);
    cancel();
    await vi.advanceTimersByTimeAsync(6000);
    expect(call).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('delivers slow list snapshots during a burst of watch updates and coalesces the trailing read', async () => {
  vi.useFakeTimers();
  const receive = vi.fn(), fail = vi.fn();
  let reads = 0;
  call.mockImplementation(async function* () {
    const n = ++reads;
    await new Promise(resolve => setTimeout(resolve, 100));
    yield n;
  });
  const render = mount({ type: ({ revision }) => useReply('runs', [], value => receive(value, revision), fail, true) });
  try {
    render({ revision: 0 });
    const [stop] = render.runEffects(deps => deps?.[0] === 'runs');
    for (let revision = 1; revision <= 12; revision++) {
      await vi.advanceTimersByTimeAsync(20);
      render({ revision });
      render.runEffects(deps => deps?.[0] === 'runs' && deps.includes(fail));
    }
    expect(receive.mock.calls).toEqual([[1, 0], [2, 4]]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(receive.mock.calls).toEqual([[1, 0], [2, 4], [3, 9], [4, 12]]);
    expect(reads).toBe(4);
    stop();
  } finally { call.mockReset(); vi.useRealTimers(); }
});

it('clears a list failure on reconnect before its retry and cancels the old timer', async () => {
  vi.useFakeTimers();
  const receive = vi.fn(), fail = vi.fn();
  call.mockImplementationOnce(async function* () { throw new Error('Failed to fetch'); })
    .mockImplementationOnce(async function* () { yield 'reconnected'; });
  const render = mount({ type: () => useReply('plugins', [], value => receive(value), fail, true) });
  try {
    render();
    const [stop] = render.runEffects(deps => deps?.[0] === 'plugins');
    await vi.advanceTimersByTimeAsync(20);
    expect(fail).toHaveBeenLastCalledWith('Failed to fetch', expect.any(Error), { token: expect.any(Object) });
    const { token } = fail.mock.lastCall[2];
    render();
    render.runEffects(deps => deps?.[0] === 'plugins' && deps.includes(fail));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fail).toHaveBeenLastCalledWith('', undefined, { clearToken: token });
    expect(fail.mock.lastCall[2].clearToken).toBe(token);
    expect(receive).toHaveBeenCalledExactlyOnceWith('reconnected');
    expect(call).toHaveBeenCalledTimes(2);
    stop();
  } finally { vi.useRealTimers(); }
});

it('counts and collapses catalog groups, then opens matches for Enter', () => {
  const add = vi.fn();
  const render = mount(<NodeList catalog={[{ name: 'http.get' }, { name: 'http.post' }]} onAdd={add} />);
  const group = () => byClass(render(), 'node-group');
  const search = () => find(render(), el => el.type === 'input').props;
  expect(group().type).toBe('details');
  expect(byClass(group(), 'group-count').props.children).toBe(2);
  group().props.onToggle({ currentTarget: { open: false } });
  expect(group().props.open).toBe(false);
  const enter = { key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() };
  search().onKeyDown(enter);
  expect(add).not.toHaveBeenCalled();
  search().onChange({ target: { value: 'post' } });
  expect(group().props.open).toBe(true);
  search().onKeyDown(enter);
  expect(add).toHaveBeenCalledExactlyOnceWith('http.post');
});

it('offers removal only for versioned workflows, including readable broken ones', () => {
  const remove = vi.fn();
  const catalog = [{ name: 'saved', workflow: {}, version: '1' }, { name: 'bad', problem: 'bad YAML', version: '2' },
    { name: 'plugin.flow', workflow: {} }, { name: 'unreadable', problem: 'no access' }];
  const render = mount(<NodeList catalog={catalog} onRemoveWorkflow={remove} />);
  const tree = render();
  const busy = render({ removingWorkflows: ['workflow remove:saved'] });
  expect(find(busy, el => el.props?.['aria-label'] === 'Remove workflow saved').props.disabled).toBe(true);
  expect(find(busy, el => el.props?.['aria-label'] === 'Remove workflow bad').props.disabled).toBe(false);
  expect(byClass(find(tree, el => el.key === 'unreadable'), 'node-actions')).toBeUndefined();
  for (const node of catalog) {
    const action = find(tree, el => el.props?.['aria-label'] === 'Remove workflow ' + node.name);
    if (node.version) action.props.onClick();
    else expect(action).toBeUndefined();
  }
  expect(remove.mock.calls).toEqual([[catalog[0]], [catalog[1]]]);
});

it.each(['v1', undefined])('shows broken node diagnostics and blocks use (version %s)', version => {
  const broken = { name: 'bad', workflow: {}, problem: 'bad.flow: invalid syntax', version };
  const add = vi.fn();
  const render = mount(<NodeList catalog={[broken, { name: 'ready' }]} onAdd={add} onRunNode={vi.fn()} onOpen={vi.fn()} onInspect={vi.fn()} />);
  const entry = byClass(render(), 'is-broken');
  expect(renderToStaticMarkup(entry)).toContain('Broken');
  expect(byClass(entry, 'node-add').props).toMatchObject({ disabled: true, draggable: false, onClick: undefined, onDragStart: undefined });
  for (const label of ['Run', 'Open', 'Inspect']) expect(button(entry, label)).toBeUndefined();
  entry.props.onFocus({ currentTarget: {} });
  const detail = renderToStaticMarkup(byClass(render(), 'node-detail'));
  expect(detail).toContain(broken.problem);
  expect(detail.includes('replace the broken file')).toBe(!!version);
  render.runEffects(deps => deps?.[0] === 'show');
  expect(call).not.toHaveBeenCalled();
  const search = () => find(render(), el => el.type === 'input').props;
  const enter = { key: 'Enter', preventDefault() {} };
  search().onKeyDown(enter);
  search().onChange({ target: { value: 'bad' } });
  search().onKeyDown(enter);
  expect(add).toHaveBeenCalledExactlyOnceWith('ready');
});

it('clamps catalog details to the sidebar and clears errors between rows and on scroll', async () => {
  const render = mount(<NodeList catalog={[{ name: 'tools.a' }, { name: 'tools.b', workflow: {},
    inputs: { options: { kind: 'object', fields: { retries: { kind: 'number', optional: true, default: 0 } } } } }]} />);
  render().props.ref.current = { getBoundingClientRect: () => ({ top: 100, height: 300 }) };
  const entry = key => find(render(), el => el.key === key && el.props.className === 'node-entry').props;
  const anchor = top => ({ currentTarget: { getBoundingClientRect: () => ({ top }) } });
  entry('tools.a').onMouseEnter(anchor(370));
  const detail = () => byClass(render(), 'node-detail');
  detail().props.ref.current = { offsetHeight: 120 };
  call.mockImplementationOnce(async function* () { throw new Error('Missing A'); });
  const [cleanup] = render.runEffects(deps => deps?.[0] === 'show');
  await vi.waitFor(() => expect(byClass(detail(), 'problem')?.props.children).toBe('Missing A'));
  expect(detail().props.style['--detail-top']).toBe('180px');
  cleanup();
  entry('tools.b').onFocus(anchor(130));
  expect(renderToStaticMarkup(detail())).toMatch(/tools.b.*Workflow.*Inputs.*sub-port.*retries.*type-number.*optional.*default 0/);
  expect(byClass(detail(), 'problem')).toBeUndefined();
  expect(detail().props.style['--detail-top']).toBe('30px');
  byClass(render(), 'node-list').props.onScroll();
  expect(detail()).toBeUndefined();
});

it('dismisses a stale catalog description and fetches the replacement workflow with the same name', async () => {
  const catalog = [{ name: 'fetch', workflow: {}, doc: 'Version two' }];
  const render = mount(<NodeList catalog={[{ name: 'fetch', workflow: {} }]} />);
  const hover = tree => byClass(tree, 'node-entry').props.onMouseEnter({ currentTarget: {} });
  const describe = async (draw, doc) => {
    hover(draw());
    draw();
    call.mockImplementationOnce(async function* () { yield { name: 'fetch', doc }; });
    const [cleanup] = render.runEffects(deps => deps?.[0] === 'show');
    await vi.waitFor(() => expect(renderToStaticMarkup(byClass(draw(), 'node-detail'))).toContain(doc));
    cleanup();
  };
  await describe(render, 'Old description');
  const updated = () => render({ catalog });
  updated();
  render.runEffects(deps => deps?.[0] === catalog);
  expect(byClass(updated(), 'node-detail')).toBeUndefined();
  await describe(updated, 'Fresh description');
  expect(call).toHaveBeenCalledTimes(2);
});

it('runs catalog nodes, opens local workflows, inspects plugin workflows and adds matching plugins', () => {
  const catalog = [{ name: 'mine', workflow: {}, version: '1' }, { name: 'tool.chat', workflow: {} }];
  const open = vi.fn(), inspect = vi.fn(), run = vi.fn(), add = vi.fn();
  const render = mount(<NodeList catalog={catalog} onOpen={open} onInspect={inspect} onRunNode={run} availablePlugins={plugins} onAddPlugin={add} />);
  const list = render();
  button(list, 'Open').props.onClick();
  button(list, 'Inspect').props.onClick();
  button(list, 'Run').props.onClick();
  expect(open).toHaveBeenCalledWith('mine');
  expect(inspect).toHaveBeenCalledWith('tool.chat');
  expect(run).toHaveBeenCalledWith('mine');
  const invoker = {};
  button(list, 'Run').props.onClick({ currentTarget: invoker });
  expect(run).toHaveBeenCalledWith('mine', invoker);
  const search = find(list, el => el.type === 'input').props.onChange;
  search({ target: { value: 'models' } });
  const matches = render();
  expect(renderToStaticMarkup(matches)).toMatch(/Available plugins.*openai.*Starter.*Add/);
  const available = mount(find(matches, el => el.props?.entries?.length));
  button(available(), 'Add').props.onClick();
  expect(add).toHaveBeenCalledWith('starter:openai');
  search({ target: { value: 'missing' } });
  expect(renderToStaticMarkup(render())).toContain('No matching nodes or plugins.');
});

const catalog = [{ name: 'read', doc: 'Read a page', outputs: { body: 'text' } }];
const workflow = {
  inputs: { page: 'text', key: 'secret' }, outputs: { answer: '', wired: '=read.body' }, steps: { read: { use: 'read' } },
  view: { cards: { inputs: [{ id: 'in2', title: 'Settings', ports: ['page'] }], outputs: [{ id: 'out2', ports: ['answer'] }] } },
};

function select(id, props) {
  vi.stubGlobal('document', {});
  const render = mount(Canvas({ workflow, catalog, ...props }).props.children);
  const tree = render();
  const drawing = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }) };
  tree.props.ref.current = { querySelector: selector => selector === '.drawing' ? drawing : null, closest: () => null };
  const flow = find(tree, el => el.type === ReactFlow);
  flow.props.onNodeClick({ target: { closest: () => null } }, { id });
  return render;
}

const inspector = tree => find(tree, el => el.props?.inspector);
const drawing = tree => find(tree, el => el.type === ReactFlow).props;
const boundary = tree => mount(find(mount(inspector(tree))(), el => el.props?.fieldProps && el.props?.data))();
const byClass = (tree, name) => find(tree, el => el.props?.className?.split(' ').includes(name));

async function check(render, report = emptyReport) {
  call.mockImplementationOnce(async function* () { yield report; });
  render.runEffects(deps => deps?.[0] === 'check');
  await vi.waitFor(() => expect(drawing(render()).nodes[0].data.fresh).toBe(true));
}

function stepCard(tree, name) {
  const flow = drawing(tree);
  return mount({ type: flow.nodeTypes.step, props: flow.nodes.find(node => node.data.name === name) })();
}

function cardMarkup(tree, id) {
  const { nodes, nodeTypes: { step: Card } } = drawing(tree);
  return renderToStaticMarkup(<Card {...nodes.find(node => node.id === id)} />);
}

function closeInspector(tree) {
  const close = byClass(tree, 'close');
  expect(close.props).toMatchObject({ 'aria-label': 'Close', children: { type: Icon, props: { name: 'close' } } });
  expect(close.props.title).toContain('Close');
  expect(renderToStaticMarkup(close)).not.toContain('<title');
  close.props.onClick();
}

it('keeps malformed inline boxes inspectable and replaceable without mounting their canvas', () => {
  const nullPort = { inputs: { x: null } };
  for (const use of [{ steps: { bad: null } }, { doc: 123 }, { steps: { bad: { use: 'read', doc: 123 } } },
    nullPort, { steps: { bad: { use: nullPort } } }]) {
    const change = vi.fn();
    const field = mount(<Field port={{ kind: 'node' }} value={{ use }} onChange={change} issues={[{ message: 'Invalid step' }]} />)();
    expect(renderToStaticMarkup(field)).toContain('Node in box');
    expect(byClass(field, 'box-inputs')).toBeUndefined();
    const editor = mount(find(field, el => el.props?.workflow === use));
    byClass(editor(), 'open-box').props.onClick();
    const dialog = find(editor(), el => el.type === Dialog);
    expect(byClass(dialog, 'box-captures')).toBeUndefined();
    expect(find(dialog, el => el.type === Canvas)).toBeUndefined();
    expect(byClass(dialog, 'toolbar-description').props.value).toBe('');
    expect(renderToStaticMarkup(dialog.props.children)).toMatch(/Invalid step.*Invalid inline workflow/);
    button(dialog, 'Back').props.onClick();
    expect(find(editor(), el => el.type === Dialog)).toBeUndefined();
    button(field, 'Clear').props.onClick();
    expect(change).toHaveBeenCalledWith(undefined);
  }
});

it('ignores non-string notes and inline descriptions on cards and in inspectors', () => {
  const flow = { steps: { bad: { doc: 123, use: { doc: 456, steps: { bad: null } } } } };
  const id = handle(['steps', 'bad']), edit = vi.fn();
  const render = select(id, { workflow: flow, onEdit: edit });
  const panel = mount(inspector(render()))(), note = byClass(panel, 'step-note-input');
  expect(note.props.value).toBe('');
  expect(byClass(panel, 'node-doc')).toBeUndefined();
  note.props.onBlur();
  expect(edit).not.toHaveBeenCalled();
  inspector(render()).props.data.choose({});
  const card = stepCard(render(), 'bad');
  expect(byClass(card, 'step-note')).toBeUndefined();
  expect(byClass(card, 'node-name-doc')).toBeUndefined();
  for (const props of [{ readOnlyMode: 'plugin' }, { record: { workflow: flow, steps: {} } }]) {
    const tree = select(id, { workflow: flow, ...props })();
    expect(renderToStaticMarkup(byClass(tree, 'inspector'))).not.toMatch(/123|456/);
  }
});

it('retains expanded lists, JSON, nested details and scalar text only for the same run and path', () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  const render = mount(<Value runId="one" path={['step']} value={items} />);
  byClass(render(), 'show-all').props.onClick();
  expect(byClass(render({ value: [...items, 10] }), 'show-all')).toBeUndefined();
  button(render(), 'JSON').props.onClick();
  expect(byClass(render({ value: [...items, 10] }), 'value-json').props.children).toContain('10');
  for (const update of [{ runId: 'two' }, { path: ['other'] }]) {
    const tree = render(update);
    expect(byClass(tree, 'value-json')).toBeUndefined();
    expect(byClass(tree, 'show-all')).toBeDefined();
  }
  const restored = mount(<Value runId="one" path={['step']} value={items} />);
  button(restored(), 'Structured').props.onClick();
  expect(byClass(restored(), 'show-all')).toBeUndefined();
  const nested = mount(<Value runId="one" path={['result']} value={{ info: { n: 1 }, note: 'x'.repeat(1000) }} />);
  const child = name => mount(find(nested(), el => el.type?.name === name));
  const details = child('NestedValue');
  details().props.onToggle({ currentTarget: { open: false } });
  expect(child('NestedValue')({ value: { n: 2 } }).props.open).toBe(false);
  expect(details({ runId: 'two' }).props.open).toBe(true);
  const scalar = child('Scalar');
  button(scalar(), 'Show all').props.onClick();
  expect(button(child('Scalar')({ value: 'y'.repeat(1000) }), 'Show all')).toBeUndefined();
  expect(button(scalar({ runId: 'two' }), 'Show all')).toBeDefined();
});

it('reuses graph data on position changes and rebuilds ownership when boundary cards change', async () => {
  const render = select(handle(['steps', 'read']), { onEdit: vi.fn() });
  const flow = set(workflow, ['steps', 'read', 'in', 'url'], '=inputs.page');
  const reference = { path: ['steps', 'read', 'in', 'url'], from: ['inputs', 'page'] };
  render({ workflow: flow });
  call.mockImplementationOnce(async function* () { yield { ...emptyReport, references: [reference] }; });
  render.runEffects(deps => deps?.[0] === 'check');
  await vi.waitFor(() => expect(drawing(render({ workflow: flow })).edges).toHaveLength(1));
  const before = drawing(render({ workflow: flow }));
  const id = handle(['steps', 'read']), position = { x: 20, y: 80 };
  const moved = set(flow, ['view', 'positions', id], position);
  const after = drawing(render({ workflow: moved }));
  const read = graph => graph.nodes.find(node => node.id === id);
  expect(read(after).position).toEqual(position);
  expect(read(after).data.inputs).toBe(read(before).data.inputs);
  const regrouped = drawing(render({ workflow: set(moved, ['view', 'cards'], undefined) }));
  expect(regrouped.edges[0].source).not.toBe(before.edges[0].source);
  expect(regrouped.edges[0].source).toBe(handle(['inputs']));
});

it('tables flat records with exact row and cell actions, bounded rows and lazy raw JSON', async () => {
  const file = { $file: 'original', name: 'note.txt', size: 200 };
  const rows = [{ amount: 0, paid: false, file, note: null }, ...Array.from({ length: 8 }, (_, i) => ({ amount: i, note: '' }))];
  const toJSON = vi.fn(() => [...rows]);
  Object.defineProperty(rows, 'toJSON', { value: toJSON });
  const onUse = vi.fn(), writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const render = mount(<Value value={rows} path={['read', 'items']} onUse={onUse} />);
  const tree = render(), html = renderToStaticMarkup(tree);
  expect(html).toMatch(/value-table.*val-idx">#.*amount.*paid.*file.*note.*is-num.*val-num">0.*is-false.*val-file.*note.txt.*val-null/);
  expect(html).toContain('<td class="val-missing">—</td>');
  expect(html).not.toContain('Use =read.items.1.paid');
  expect(html).toContain('Show all 9');
  const body = () => find(render(), el => el.type === 'tbody').props.children;
  expect(body()).toHaveLength(8);
  const event = { preventDefault() {}, stopPropagation() {} };
  for (const [suffix, value] of [[[], rows[0]], [['file'], file], [['note'], null], [['amount'], 0], [['paid'], false]]) {
    const path = ['read', 'items', 0, ...suffix];
    const use = el => el.props?.title === 'Use =' + path.join('.');
    const cell = find(tree, el => el.type === 'td' && find(el, use));
    expect(cell.props.tabIndex).toBe(0);
    find(cell, use).props.onClick(event);
    expect(onUse).toHaveBeenLastCalledWith(path);
    await find(cell, el => el.props?.title === 'Copy value').props.onClick(event);
    expect(writeText).toHaveBeenLastCalledWith(JSON.stringify(value, null, 2));
  }
  byClass(tree, 'show-all').props.onClick();
  expect(body()).toHaveLength(9);
  expect(toJSON).not.toHaveBeenCalled();
  button(render(), 'JSON').props.onClick();
  const raw = render();
  expect(toJSON).toHaveBeenCalledOnce();
  expect(byClass(raw, 'value-json').props.children).toBe(JSON.stringify([...rows], null, 2));
  button(raw, 'Structured').props.onClick();
  expect(byClass(render(), 'value-table')).toBeDefined();
});

it('shows aligned fields without an object header, with nested previews and indexed non-table lists', () => {
  const value = { text: 'hello', nested: { x: 5, y: true }, blank: '' };
  const html = renderToStaticMarkup(<Value value={value} />);
  expect(html).toMatch(/value-kv.*value-kv-row.*text.*value-text.*hello.*<details class="value-kv-nested" open=""><summary>.*nested.*value-brief">x: 5, y: true.*val-num.*val-muted/);
  expect(html).not.toMatch(/Object ·|value-summary/);
  expect(renderToStaticMarkup(<Value value={{}} />)).toContain('val-muted">{}</span>');
  const list = renderToStaticMarkup(<Value value={[false, { score: 2 }]} />);
  expect(list).toMatch(/value-key">0.*is-false.*value-key">1.*score: 2/);
  expect(list).not.toContain('value-table');
  expect(renderToStaticMarkup(<Value value={Array.from({ length: 2 }, () => ({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }))} />)).not.toContain('value-table');
});

it('opens top-level output tables, folds deeper values and shows empty collections as leaves', () => {
  const value = { groups: [{ sum: 1 }, { sum: 2 }], json: { deeper: { n: 3 }, empty: [] }, blank: {} };
  const html = renderToStaticMarkup(<Value value={value} path={['read']} onUse={vi.fn()} />);
  expect(html.match(/<details class="value-kv-nested" open=""/g)).toHaveLength(2);
  expect(html).toMatch(/groups.*value-table.*json.*<details class="value-kv-nested"><summary>.*deeper/);
  expect(html.match(/<details/g)).toHaveLength(3);
  expect(html).toContain('val-muted">[]</span>');
  expect(html).toContain('val-muted">{}</span>');
  expect(html).toContain('Use =read.json.empty');
  for (const empty of [[], {}]) {
    const leaf = renderToStaticMarkup(<Value value={empty} />);
    expect(leaf).toContain('val-muted">' + JSON.stringify(empty) + '</span>');
    expect(leaf).not.toContain('<details');
  }
});

it('shows only the most recent clipboard feedback for the current result', async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const writeText = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const render = mount(<Value value="old" />);
  const copy = tree => find(tree, el => el.props?.title === 'Copy value').props.onClick({ preventDefault() {}, stopPropagation() {} });
  const replaced = copy(render());
  const current = () => render({ value: 'new' });
  current();
  first.resolve();
  await replaced;
  expect(renderToStaticMarkup(current())).not.toContain('Copied');
  const older = copy(current());
  await copy(current());
  second.reject(new Error('Stale error'));
  await older;
  expect(renderToStaticMarkup(current())).toContain('Copied');
  expect(renderToStaticMarkup(current())).not.toContain('Stale error');
  expect(renderToStaticMarkup(render())).not.toContain('Copied');
});

function objectEditor(value, props = {}) {
  const change = vi.fn(next => { value = typeof next === 'function' ? next(value) : next; });
  const render = mount(<Field port={{ kind: 'object' }} path={['steps', 'read', 'in', 'options']} onChange={change} {...props} />);
  const draw = () => render({ value });
  const control = label => find(draw(), el => el.props?.['aria-label'] === label)?.props;
  const row = key => mount(find(draw(), el => el.type === Field && el.props.path.at(-1) === key));
  const input = key => find(row(key)(), el => el.props?.['aria-label'] === 'Value for ' + key).props;
  const edit = (key, value) => {
    const target = { value, setCustomValidity: vi.fn() };
    const field = input(key);
    field.onChange({ target });
    field.onBlur?.({ target });
    return target;
  };
  const name = (from, value, key = 'Enter') => {
    const label = from === null ? 'New field name' : 'Field name ' + from;
    const target = { value, setCustomValidity: vi.fn() };
    const event = { target, currentTarget: target, key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    control(label).onChange(event);
    if (key === 'blur') control(label).onBlur(event);
    else control(label).onKeyDown(event);
    return event;
  };
  return { draw, change, control, input, edit, name, row, get value() { return value; }, runEffects: render.runEffects };
}

it('adds and renames object keys safely, rejects blank or duplicate names and cancels with Escape', () => {
  const editor = objectEditor(undefined);
  const { draw, control, name } = editor;
  button(draw(), '+ Add field').props.onClick();
  expect(name(null, ' ').target.setCustomValidity).toHaveBeenCalledWith('Enter a field name.');
  expect(button(draw(), 'JSON').props.disabled).toBe(true);
  expect(editor.change).not.toHaveBeenCalled();
  const enter = name(null, 'first');
  expect(enter.preventDefault).toHaveBeenCalledOnce();
  expect(enter.stopPropagation).toHaveBeenCalledOnce();
  expect(editor.value).toEqual({ first: '' });
  button(draw(), '+ Add field').props.onClick();
  expect(name(null, 'first').target.setCustomValidity).toHaveBeenCalledWith('Field already exists.');
  name(null, 'second', 'blur');
  name('first', 'second');
  expect(control('Field name second').disabled).toBe(true);
  name('first', 'second', 'Escape');
  expect(control('Field name first').value).toBe('first');
  name('first', '__proto__', 'blur');
  expect(Object.keys(editor.value)).toEqual(['__proto__', 'second']);
  expect(editor.value.__proto__).toBe('');
  expect(control('Type for __proto__').value).toBe('text');
  button(draw(), '+ Add field').props.onClick();
  name(null, 'cancelled', 'Escape');
  expect(control('New field name')).toBeUndefined();
  expect(Object.keys(editor.value)).toHaveLength(2);
});

it('keeps explicit row types, locks structure for invalid numbers and JSON, and never removes a blank draft', () => {
  const editor = objectEditor({ a: '10', b: 1, c: false, d: null, e: [], f: {} });
  const { draw, control, input, edit } = editor;
  expect(Object.keys(editor.value).map(key => control('Type for ' + key).value)).toEqual(['text', 'num', 'bool', 'json', 'json', 'json']);
  const changeType = value => control('Type for a').onChange({ target: { value } });
  edit('a', 'false');
  expect(editor.value.a).toBe('false');
  changeType('num');
  expect(editor.value.a).toBe(0);
  expect(input('a').type).toBe('number');
  expect(edit('a', '').setCustomValidity).toHaveBeenCalledWith('Enter a number.');
  expect(editor.value.a).toBe(0);
  expect(button(draw(), 'JSON').props.disabled).toBe(true);
  for (const label of ['Remove field a', 'Type for b', 'Field name c']) expect(control(label).disabled).toBe(true);
  edit('a', '1.5');
  expect(editor.value.a).toBe(1.5);
  expect(button(draw(), 'JSON').props.disabled).toBe(false);
  changeType('bool');
  expect(editor.value.a).toBe(false);
  edit('a', 'true');
  expect(editor.value.a).toBe(true);
  changeType('json');
  expect(editor.value.a).toBeNull();
  for (const invalid of ['', '{']) {
    edit('a', invalid);
    expect(editor.value.a).toBeNull();
    expect(button(draw(), 'JSON').props.disabled).toBe(true);
  }
  edit('a', '"text"');
  expect(editor.value.a).toBe('text');
  expect(control('Type for a').value).toBe('json');
  editor.name('a', 'new');
  expect(control('Type for new').value).toBe('json');
  expect(input('new').value).toBe('"text"');
  control('Type for new').onChange({ target: { value: 'text' } });
  expect(editor.value.new).toBe('text');
  expect(control('Type for new').value).toBe('text');
});

it('keeps structural actions available while typing valid keys and values and converts the just-blurred value', () => {
  const editor = objectEditor({ limit: 'old', title: 'start', wired: '=read.body' });
  const { draw, control } = editor;
  const enabled = () => {
    for (const label of ['JSON', '+ Add field', 'Clear']) expect(button(draw(), label).props.disabled).toBeFalsy();
    for (const label of ['Field name title', 'Type for limit', 'Remove field limit']) expect(control(label).disabled).toBeFalsy();
  };
  const target = { value: '800', setCustomValidity: vi.fn() };
  const input = editor.input('limit');
  input.onChange({ target });
  enabled();
  const select = control('Type for limit');
  input.onBlur({ target });
  select.onChange({ target: { value: 'num' } });
  expect(editor.value.limit).toBe(800);
  control('Type for limit').onChange({ target: { value: 'text' } });
  expect(editor.value.limit).toBe('800');
  for (const value of [true, false]) {
    editor.edit('limit', String(value));
    control('Type for limit').onChange({ target: { value: 'bool' } });
    expect(editor.value.limit).toBe(value);
    control('Type for limit').onChange({ target: { value: 'text' } });
    expect(editor.value.limit).toBe(String(value));
  }
  target.value = 'renamed';
  control('Field name limit').onChange({ target });
  enabled();
  control('Field name limit').onBlur({ target });
  expect(editor.value.renamed).toBe('false');
  button(draw(), 'JSON').props.onClick();
  target.value = '{"limit":1}';
  control('JSON value').onChange({ target });
  expect(button(draw(), 'Fields').props.disabled).toBe(false);
  control('JSON value').onBlur({ target });
  button(draw(), 'Fields').props.onClick();
  expect(editor.value).toEqual({ limit: 1 });
});

it('locks object actions for invalid shared drafts only, including linked Clear', () => {
  const path = ['steps', 'read', 'in', 'options', 'limit'];
  for (const error of ['', 'Enter a number.']) {
    const drafts = { [handle(path)]: { path, error, text: error ? '' : '22', controlKind: 'kv-num', shape: 'number' } };
    const { draw, control } = objectEditor({ limit: 1, wired: '=source.text' }, { drafts, onDraftChange: vi.fn() });
    for (const label of ['JSON', '+ Add field', 'Clear']) expect(!!button(draw(), label).props.disabled).toBe(!!error);
    expect(!!find(draw(), el => el.props?.title === (error ? 'Finish or clear active edits first' : 'Clear input')).props.disabled).toBe(!!error);
    expect(!!control('Type for limit').disabled).toBe(!!error);
    expect(!!control('Field name wired').disabled).toBe(!!error);
  }
});

it('keeps non-round-trippable keys in JSON and multiline strings in a two-row textarea', () => {
  for (const key of ['', '  ', 'a\nb']) {
    const value = { [key]: 'ok' }, { draw, control } = objectEditor(value);
    expect(button(draw(), 'Fields')).toBeUndefined();
    expect(JSON.parse(control('JSON value').value)).toEqual(value);
  }
  const editor = objectEditor({ note: '==line 1\nline 2' });
  const textarea = find(editor.row('note')(), el => el.type === 'textarea');
  expect(textarea.props).toMatchObject({ rows: 2, value: '=line 1\nline 2' });
  const blur = vi.fn();
  textarea.props.onKeyDown({ key: 'Enter', currentTarget: { tagName: 'TEXTAREA', blur } });
  expect(blur).not.toHaveBeenCalled();
  editor.edit('note', '=line 1\nline 2\nline 3');
  expect(editor.value.note).toBe('==line 1\nline 2\nline 3');
});

it('follows undo and edits from another view while retaining JSON for its own scalar commits', () => {
  const editor = objectEditor({ key: 'hello' });
  const type = () => editor.control('Type for key');
  type().onChange({ target: { value: 'num' } });
  expect(type().value).toBe('num');
  editor.change({ key: 'hello' });
  expect(type().value).toBe('text');
  expect(editor.input('key').value).toBe('hello');
  type().onChange({ target: { value: 'json' } });
  editor.edit('key', '42');
  expect(type().value).toBe('json');
  editor.change({ key: 3 });
  expect(type().value).toBe('num');
  editor.change({ key: true });
  expect(type().value).toBe('bool');
});

it('escapes object defaults exactly once in expressions and never offers connections in literal defaults', () => {
  const fallback = { body: '=a.text', nested: ['==b.text', { value: '=c.text' }], limit: 1 };
  const port = { kind: 'object', default: fallback };
  const editor = objectEditor(undefined, { port });
  expect(editor.input('body').value).toBe('=a.text');
  expect(byClass(editor.draw(), 'linked')).toBeUndefined();
  editor.edit('limit', '2');
  editor.edit('limit', '3');
  expect(editor.value).toEqual({ body: '==a.text', nested: ['===b.text', { value: '==c.text' }], limit: 3 });
  const raw = objectEditor(undefined, { port });
  button(raw.draw(), 'JSON').props.onClick();
  expect(JSON.parse(raw.control('JSON value').value)).toEqual({ ...editor.value, limit: 1 });
  expect(byClass(objectEditor(fallback, { port }).draw(), 'linked')).toBeDefined();
  const connectHere = vi.fn();
  const literal = objectEditor(undefined, { port, connectHere, references: false });
  literal.edit('limit', '4');
  expect(literal.value).toEqual({ ...fallback, limit: 4 });
  expect(connectHere).not.toHaveBeenCalled();
});

it('materializes outer list defaults once and preserves explicit bindings, box expressions and literal inputs', () => {
  const fallback = [{ label: '=a.text', limit: 1 }];
  const item = { kind: 'object' };
  const port = { kind: 'list', item, default: fallback };
  for (const [references, value, expected] of [[true, undefined, '==a.text'], [false, undefined, '=a.text'], [true, fallback, '=a.text']]) {
    const change = vi.fn();
    const list = mount(<Field port={port} path={['steps', 'read', 'in', 'rows']} value={value} references={references} onChange={change} />)();
    const row = mount(find(list, el => el.type === Field))();
    expect(!!byClass(row, 'linked')).toBe(value === fallback);
    const limit = mount(find(row, el => el.type === Field && el.props.path.at(-1) === 'limit'))();
    const input = find(limit, el => el.type === 'input').props;
    const target = { value: '2', setCustomValidity() {} };
    input.onChange({ target });
    input.onBlur({ target });
    expect(change.mock.lastCall[0](value)).toEqual([{ label: expected, limit: 2 }]);
  }
  const box = { use: { steps: { a: { use: 'fetch' } }, outputs: { data: '=a.body' } }, in: { page: '=inputs.page' } };
  const typed = { kind: 'object', fields: { action: { kind: 'node' }, label: { kind: 'text' } }, default: { action: box, label: '=literal' } };
  const tree = mount(<Field port={typed} onChange={vi.fn()} />)();
  const action = find(tree, el => el.props?.label === 'action').props.value;
  expect(action).toEqual({ ...box, in: { page: '==inputs.page' } });
  expect(action.use.outputs.data).toBe('=a.body');
  expect(find(tree, el => el.props?.label === 'label').props.value).toBe('==literal');
  expect(fallback[0].label).toBe('=a.text');
});

it.each(['catalog', 'checked description'])('preserves an inline workflow inside a named default box when editing or wiring its sibling via the %s', async source => {
  const path = ['steps', 'read', 'in', 'action'], target = [...path, 'in', 'over'];
  const use = { inputs: { item: 'text', prefix: 'text' }, outputs: { result: '=inputs.item' } };
  const action = { use, in: { prefix: '=inputs.prefix' } };
  const port = { kind: 'node', default: { use: 'map', in: { over: ['x'], do: action } } };
  const inputs = { over: 'list of T', do: { kind: 'node', type: 'node(T) gives U' } };
  const catalog = [{ name: 'retry', inputs: { action: port } }, { name: 'map', inputs: source === 'catalog' ? inputs : {} }];
  const descriptions = source === 'catalog' ? {} : { [JSON.stringify(path)]: { inputs } };
  const change = vi.fn();
  const field = mount(<Field port={port} path={path} catalog={catalog} descriptions={descriptions} onChange={change} />)();
  find(field, el => el.type === Field && el.props.label === 'over').props.onChange(['updated']);
  const expected = { use, in: { prefix: '==inputs.prefix' } };
  expect(change.mock.lastCall[0](undefined)).toEqual({ use: 'map', in: { over: ['updated'], do: expected } });

  const flow = { inputs: { pages: 'list of text' }, steps: { read: { use: 'retry' } } };
  const edit = vi.fn(), from = ['inputs', 'pages'];
  const render = select(handle(['steps', 'read']), { workflow: flow, catalog, onEdit: edit });
  await check(render, { ...emptyReport, nodes: descriptions });
  call.mockImplementationOnce(async function* () { yield { ...emptyReport, references: [{ path: target, from }] }; });
  await drawing(render()).onConnect({ sourceHandle: handle(from), targetHandle: handle(target) });
  const wired = edit.mock.lastCall[0](flow).steps.read.in.action;
  expect(wired.in).toEqual({ over: '=inputs.pages', do: expected });
  expect(wired.in.do.use.outputs.result).toBe('=inputs.item');
  expect(action.in.prefix).toBe('=inputs.prefix');
});

it('switches object modes without writing, preserves stored literals and moves sockets to the active controls', () => {
  const socket = vi.fn(), refreshSockets = vi.fn();
  const editor = objectEditor({ title: '==literal', nested: { text: '==inside' } }, { socket, refreshSockets });
  const { draw, input, edit, change } = editor;
  const path = ['steps', 'read', 'in', 'options'];
  expect(input('title').value).toBe('=literal');
  expect(input('nested').value).toBe('{"text":"==inside"}');
  expect(socket).toHaveBeenCalledWith(path, { kind: 'object' }, false, expect.anything());
  expect(socket).toHaveBeenCalledWith([...path, 'title'], {}, true, expect.objectContaining({ value: '==literal' }));
  button(draw(), 'JSON').props.onClick();
  socket.mockClear();
  const raw = find(draw(), el => el.type === 'textarea').props;
  expect(JSON.parse(raw.value)).toEqual(editor.value);
  expect(socket).toHaveBeenCalledExactlyOnceWith(path, { kind: 'object' }, true, expect.anything());
  editor.runEffects(deps => deps?.[0] === false && deps.length === 2);
  expect(refreshSockets).toHaveBeenCalledOnce();
  const target = { value: '{', setCustomValidity: vi.fn() };
  raw.onChange({ target });
  raw.onBlur({ target });
  expect(button(draw(), 'Fields').props.disabled).toBe(true);
  target.value = raw.value;
  raw.onChange({ target });
  raw.onBlur({ target });
  button(draw(), 'Fields').props.onClick();
  expect(change).not.toHaveBeenCalled();
  edit('title', '=updated');
  expect(editor.value.title).toBe('==updated');
  const plain = objectEditor({ title: '=read.body' }, { references: false });
  expect(plain.input('title').value).toBe('=read.body');
  plain.edit('title', '=text');
  expect(plain.value.title).toBe('=text');
});

it('restores detached object drafts and keeps their paths locked until resolved', () => {
  const path = ['steps', 'read', 'in', 'options'], at = [...path, 'timeout'];
  const onDraftChange = vi.fn(), connectHere = vi.fn(() => <button type="button">Connect here</button>);
  const props = { draftPrefix: handle(['steps', 'box']), onDraftChange, connectHere };
  const id = parts => props.draftPrefix + ':' + handle(parts);
  const key = { controlKind: 'kv-key', path, from: 'timeout', text: ' ', error: 'Enter a field name.', detached: true };
  const editor = objectEditor({ timeout: 3 }, { ...props, drafts: { [id(path)]: key } });
  expect(editor.control('Field name timeout').value).toBe(' ');
  editor.runEffects(deps => deps?.[1] === id(path));
  expect(onDraftChange).toHaveBeenCalledWith(id(path), { ...key, detached: false });
  expect(button(editor.draw(), 'JSON').props.disabled).toBe(true);
  expect(connectHere).not.toHaveBeenCalled();
  editor.name('timeout', ' ', 'Escape');
  expect(onDraftChange).toHaveBeenLastCalledWith(id(path), null);
  const draft = { controlKind: 'kv-json', shape: 'json', path: at, text: '[', error: 'Incomplete', detached: true };
  const row = objectEditor({ timeout: 3 }, { ...props, drafts: { [id(at)]: draft } });
  expect(row.control('Type for timeout').value).toBe('json');
  expect(row.input('timeout').value).toBe('[');
  expect(row.control('Remove field timeout').disabled).toBe(true);
  expect(button(row.draw(), 'JSON').props.disabled).toBe(true);
  const clean = objectEditor({ timeout: 3 }, props);
  expect(button(clean.draw(), 'Connect here')).toBeDefined();
  expect(connectHere).toHaveBeenCalledWith(at);
});

it('clears a linked value without deleting its key and distinguishes removing the last key from clearing the object', () => {
  const editor = objectEditor({ source: '=read.body' });
  const { draw, control } = editor;
  const linked = byClass(draw(), 'linked');
  expect(renderToStaticMarkup(linked)).toContain('read.body');
  button(linked, 'Clear').props.onClick();
  expect(editor.value).toEqual({ source: '' });
  control('Remove field source').onClick();
  expect(editor.value).toEqual({});
  button(draw(), 'Clear').props.onClick();
  expect(editor.value).toBeUndefined();
  for (const [value, props] of [['=read.body'], [null], [[]], [{ $file: 'id' }], [{}, { closed: true }],
    [{}, { onChange: undefined }], [{}, { port: { kind: 'object', fields: { name: 'text' } } }]]) {
    expect(button(objectEditor(value, props).draw(), 'Fields')).toBeUndefined();
  }
});

it('keeps full values in the tooltips of compact box, list and object previews', () => {
  const preview = (value, port) => mount(<Value value={value} port={port} compact />)().props;
  const box = { use: 'data.value', in: { value: '预算内' } };
  const list = [{ category: '餐饮' }, { category: '交通' }];
  const object = { total: 50, paid: false, fee: 0 };
  expect(preview(box, { kind: 'node' })).toMatchObject({ children: '"预算内" · data.value', title: JSON.stringify(box, null, 2) });
  expect(preview(list)).toMatchObject({ children: '2 items · 餐饮, 交通', title: JSON.stringify(list, null, 2) });
  expect(preview(object)).toMatchObject({ children: 'total: 50, paid: false +1', title: JSON.stringify(object, null, 2) });
});

it('interprets references only in authored previews and skips unused closed field serialization', () => {
  const value = { text: '=read.body', limit: '=inputs.budget' };
  const preview = references => mount(find(mount(<Field closed value={value} references={references} />)(), el => el.type === Value))().props.children;
  expect(preview(true)).toBe('body, budget');
  expect(preview(false)).toBe('text: "=read.body", limit: "=inputs.budget"');
  const toJSON = vi.fn(() => value);
  mount(<Field closed value={{ toJSON }} />)();
  expect(toJSON).not.toHaveBeenCalled();
});

it('reuses an accepted wire report and forwards it to the editor until the revision changes', async () => {
  let current = workflow;
  const onCheck = vi.fn();
  const render = select(handle(['steps', 'read']), { onEdit: update => { current = update(current); }, revision: 'one', onCheck });
  const path = ['outputs', 'answer'], from = ['read', 'body'];
  const report = { ...emptyReport, references: [{ path, from }] };
  call.mockImplementation(async function* () { yield report; });
  await drawing(render()).onConnect({ sourceHandle: handle(from), targetHandle: handle(path) });
  expect(current.outputs.answer).toBe('=read.body');
  expect(onCheck).toHaveBeenCalledExactlyOnceWith({ document: content(current), revision: 'one', report });
  expect(drawing(render({ workflow: current })).nodes[0].data.fresh).toBe(true);
  render.runEffects(deps => deps?.[0] === 'check');
  expect(call).toHaveBeenCalledOnce();
  render({ workflow: current, revision: 'two' });
  render.runEffects(deps => deps?.[0] === 'check');
  expect(call).toHaveBeenCalledTimes(2);
});

it('does not publish a probe or a rejected proposal report for a rescue edit', async () => {
  const onEdit = vi.fn(), accepted = vi.fn();
  const render = mount({ type: () => useProposal(workflow, onEdit, '(inline)', 'one', {}, '', accepted) });
  const [, propose, , , probe] = render();
  const trial = { workflow: { ...workflow, doc: 'Trial' } };
  call.mockImplementationOnce(async function* () { yield emptyReport; })
    .mockImplementationOnce(async function* () { yield { ...emptyReport, problems: [{ message: 'Invalid connection' }] }; });
  await probe([trial]);
  expect(onEdit).not.toHaveBeenCalled();
  await propose(() => trial, message => ({ workflow, message }));
  expect(onEdit).toHaveBeenCalledOnce();
  expect(accepted).not.toHaveBeenCalled();
});

it.each(['note blur', 'description blur', 'submit', 'timer', 'structural'])('coalesces doc-only checks and sends the full latest workflow on %s', async mode => {
  vi.useFakeTimers();
  try {
    const flushRef = { current: null };
    const render = select(handle(['steps', 'read']), { onEdit: vi.fn(), flushRef });
    let cleanup;
    const draw = (current, checkNow = false) => {
      cleanup?.();
      const tree = render({ workflow: current, checkNow });
      [cleanup] = render.runEffects(deps => deps?.[0]?.structure !== undefined);
      render.runEffects(deps => deps?.[0] === 'check');
      return tree;
    };
    call.mockImplementation(async function* () { yield emptyReport; });
    draw(workflow);
    await vi.advanceTimersByTimeAsync(0);
    const path = mode === 'note blur' ? ['steps', 'read', 'doc'] : ['doc'];
    draw(set(workflow, path, 'a'));
    vi.advanceTimersByTime(170);
    let current = set(workflow, path, 'ab');
    const tree = draw(current);
    vi.advanceTimersByTime(200);
    expect(call).toHaveBeenCalledOnce();
    if (mode === 'timer') vi.advanceTimersByTime(50);
    if (mode === 'description blur') flushRef.current();
    if (mode === 'note blur') byClass(mount(inspector(tree))(), 'step-note-input').props.onBlur();
    if (mode === 'structural') current = set(current, ['steps', 'read', 'in', 'doc'], 'data');
    draw(current, mode === 'submit');
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenLastCalledWith('check', JSON.parse(content(current)));
  } finally { vi.useRealTimers(); }
});

it('groups note edits by focus and restores the node hint when the note is cleared', () => {
  const edit = vi.fn(), render = select(handle(['steps', 'read']), { onEdit: edit });
  const step = inspector(render()), note = byClass(mount(step)(), 'step-note-input');
  expect(note.props['aria-label']).toBe('Step note');
  note.props.onFocus();
  note.props.onChange({ target: { value: 'Read' } });
  note.props.onChange({ target: { value: 'Read receipts' } });
  note.props.onFocus();
  note.props.onChange({ target: { value: '' } });
  expect(edit.mock.calls[0][1]).toBe(edit.mock.calls[1][1]);
  expect(edit.mock.calls[2][1]).not.toBe(edit.mock.calls[1][1]);
  const noted = edit.mock.calls[1][0](workflow), cleared = edit.mock.calls[2][0](noted);
  expect(cleared.steps.read).not.toHaveProperty('doc');
  step.props.data.choose({});
  const card = stepCard(render({ workflow: noted }), 'read');
  expect(byClass(card, 'step-note').props).toMatchObject({ title: 'Read receipts', children: 'Read receipts' });
  expect(byClass(card, 'node-name-doc')).toBeUndefined();
  const line = byClass(stepCard(render({ workflow: cleared }), 'read'), 'node-name');
  expect(line.props.title).toBe('Read a page');
  expect(renderToStaticMarkup(byClass(line, 'node-name-doc'))).toContain('· Read a page');
  step.props.data.toggle();
  const expanded = stepCard(render({ workflow: cleared }), 'read');
  expect(byClass(expanded, 'node-name-doc')).toBeUndefined();
  expect(byClass(expanded, 'node-doc').props.children).toBe('Read a page');
});

it('trims notes on blur in the same undo group and ignores whitespace-only notes', () => {
  const edit = vi.fn(), render = select(handle(['steps', 'read']), { onEdit: edit });
  const panel = mount(inspector(render()));
  const note = byClass(panel(), 'step-note-input');
  note.props.onFocus();
  note.props.onChange({ target: { value: '  Read receipts  ' } });
  const padded = edit.mock.calls[0][0](workflow);
  expect(padded.steps.read.doc).toBe('  Read receipts  ');
  byClass(panel(inspector(render({ workflow: padded })).props), 'step-note-input').props.onBlur();
  expect(edit.mock.calls[1][1]).toBe(edit.mock.calls[0][1]);
  expect(edit.mock.calls[1][0](padded).steps.read.doc).toBe('Read receipts');
  note.props.onChange({ target: { value: '   ' } });
  expect(edit.mock.calls[2][0](padded).steps.read).not.toHaveProperty('doc');
  inspector(render()).props.data.choose({});
  const card = stepCard(render({ workflow: { steps: { read: { use: 'read', doc: '  ' } } } }), 'read');
  expect(byClass(card, 'step-note')).toBeUndefined();
  expect(byClass(card, 'node-name-doc')).toBeDefined();
});

it('labels closed inputs with their source and resolved run value, box slots and exposed outputs', async () => {
  const flow = { inputs: { budget: 'number' }, steps: { compare: { use: 'compare', in: { limit: '=inputs.budget', then: 'notify' } } },
    outputs: { over_budget: '=compare.result' } };
  const nodes = [{ name: 'compare', inputs: { limit: 'number', then: { kind: 'node' } }, outputs: { result: 'bool' } }];
  const render = select(handle(['outputs']), { workflow: flow, catalog: nodes, onEdit: vi.fn() });
  await check(render, { ...emptyReport, references: [{ path: ['steps', 'compare', 'in', 'limit'], from: ['inputs', 'budget'] }] });
  const html = props => renderToStaticMarkup(stepCard(render(props), 'compare'));
  expect(html()).toContain('title="=inputs.budget">← budget</span>');
  expect(html()).not.toContain('>=inputs.budget<');
  expect(html()).toContain('field summary is-box');
  expect(html()).toContain('title="Workflow output: over_budget">→ over_budget</span>');
  const record = { workflow: flow, steps: { compare: { inputs: { limit: 800 } } } };
  expect(html({ onEdit: undefined, record })).toContain('← budget</span><span class="value-preview" title="800">800</span>');
  const stepRun = { id: 'live', snapshot: content(flow), step: 'compare', record };
  expect(html({ stepRun })).toContain('← budget</span><span class="value-preview" title="800">800</span>');
  const edited = { ...flow, steps: { compare: { use: 'compare', in: { limit: 450 } } } };
  const stale = render({ workflow: edited, stepRun });
  const card = renderToStaticMarkup(stepCard(stale, 'compare'));
  expect(card).toContain('>450</span>');
  expect(card).not.toMatch(/← budget|800/);
  expect(renderToStaticMarkup(byClass(stale, 'step-result'))).toMatch(/From earlier run.*800/);
  expect(html({ stepRun, workflow: { ...flow, doc: 'changed' } })).not.toContain('800');
});

it('shows current live and recorded boundary values while keeping defaults and partial runs separate', async () => {
  const flow = { inputs: { budget: { type: 'number', default: 100 } }, outputs: { total: '=inputs.budget', ok: false } };
  const render = select(handle(['inputs']), { workflow: flow, onEdit: vi.fn() });
  await check(render, { ...emptyReport, references: [{ path: ['outputs', 'total'], from: ['inputs', 'budget'] }] });
  const record = { workflow: flow, inputs: { budget: 800 }, outputs: { total: 800, ok: false } };
  const stepRun = { id: 'live', snapshot: content(flow), record };
  expect(find(boundary(render({ stepRun })), el => el.type === Field).props.value).toBe(100);
  inspector(render()).props.data.choose({});
  const html = (kind, props) => {
    const rf = drawing(render(props));
    return renderToStaticMarkup(mount({ type: rf.nodeTypes.step, props: rf.nodes.find(node => node.data.kind === kind) })());
  };
  expect(html('inputs', { stepRun })).toContain('>800</span>');
  expect(html('outputs')).toContain('title="=inputs.budget">← budget</span>');
  for (const props of [{ stepRun }, { record, onEdit: undefined }]) {
    expect(html('outputs', props)).toContain('← budget</span><span class="value-preview" title="800">800</span>');
  }
  expect(html('outputs', { stepRun: { ...stepRun, step: 'compare' } })).not.toContain('800');
  const edited = { workflow: { ...flow, outputs: { total: 0 } }, stepRun };
  expect(html('inputs', edited)).toContain('>100</span>');
  expect(html('outputs', edited)).toContain('>0</span>');
  expect(html('outputs', edited)).not.toMatch(/← budget|800/);
});

it('disconnects direct open object keys to empty text and retains normal deletion for typed and deeper paths', async () => {
  const from = ['inputs', 'page'], path = ['steps', 'read', 'in', 'options'];
  const flow = { ...workflow, steps: { read: { use: 'read', in: { options: { title: '=inputs.page', nested: { body: '=inputs.page' } } } } } };
  for (const [port, suffix, expected] of [
    [{ kind: 'object' }, ['title'], { title: '', nested: { body: '=inputs.page' } }],
    [{ kind: 'object', fields: { title: 'text' } }, ['title'], { nested: { body: '=inputs.page' } }],
    [{ kind: 'object' }, ['nested', 'body'], { title: '=inputs.page', nested: {} }],
  ]) {
    const edit = vi.fn(), target = [...path, ...suffix];
    const render = select(handle(['steps', 'read']), { workflow: flow, onEdit: edit });
    await check(render, { ...emptyReport, nodes: { '["steps","read"]': { inputs: { options: port } } }, references: [{ path: target, from }] });
    drawing(render()).onEdgeClick(null, { id: handle(target) });
    button(render(), 'Delete connection').props.onClick();
    const update = edit.mock.lastCall[0];
    expect(update(flow).steps.read.in.options).toEqual(expected);
    const changed = { ...flow, steps: { read: { use: 'read', in: { options: { title: 'edited' } } } } };
    expect(update(changed)).toBe(changed);
  }
});

it('preserves disconnected open object keys inside boxes, declared fields and lists, but deletes list items', async () => {
  const object = { kind: 'object' }, values = { title: '=inputs.page' };
  const catalog = [
    { name: 'retry', inputs: { do: { kind: 'node' }, rows: { kind: 'list', item: object }, config: { kind: 'object', fields: { values: object } },
      labels: { kind: 'list', item: { kind: 'text' } } } },
    { name: 'text.template', inputs: { values: object } },
  ];
  const inputs = { do: { use: 'text.template', in: { values } }, rows: [values], config: { values }, labels: ['=inputs.page', 'keep'] };
  const flow = { ...workflow, steps: { read: { use: 'retry', in: inputs } } };
  const cleared = { title: '' };
  for (const [suffix, expected] of [
    [['do', 'in', 'values', 'title'], { use: 'text.template', in: { values: cleared } }],
    [['rows', '0', 'title'], [cleared]],
    [['config', 'values', 'title'], { values: cleared }],
    [['labels', '0'], ['keep']],
  ]) {
    const edit = vi.fn(), path = ['steps', 'read', 'in', ...suffix];
    const render = select(handle(['steps', 'read']), { workflow: flow, onEdit: edit, catalog });
    await check(render, { ...emptyReport, references: [{ path, from: ['inputs', 'page'] }] });
    drawing(render()).onEdgeClick(null, { id: handle(path) });
    button(render(), 'Delete connection').props.onClick();
    expect(edit.mock.lastCall[0](flow).steps.read.in).toEqual({ ...inputs, [suffix[0]]: expected });
  }
});

it('blocks overlapping targets and pending wires when an invalid draft appears before or during checking', async () => {
  const path = ['steps', 'read', 'in', 'options'], key = [...path, 'limit'], sibling = [...path, 'other'];
  const pendingSource = ['inputs', 'page'], onEdit = vi.fn(), onConnected = vi.fn();
  const draftPrefix = handle(['steps', 'box']);
  const draft = (at, error, prefix = draftPrefix) => ({ [prefix + ':' + handle(at)]: { path: at, error } });
  const flow = { ...workflow, steps: { read: { use: 'read', in: { options: { limit: 1, other: 2 } } } } };
  const render = select(handle(['steps', 'read']), { workflow: flow, onEdit, onConnected, pendingSource, draftPrefix,
    catalog: [{ name: 'read', inputs: { options: { kind: 'object' } } }] });
  inspector(render()).props.data.toggle();
  const connect = drawing(render()).onConnect;
  const edge = at => ({ sourceHandle: handle(pendingSource), targetHandle: handle(at) });
  const invalid = draft(key, 'Enter a number.');
  const tree = render({ drafts: invalid });
  const panel = mount(inspector(tree))();
  expect(byClass(panel, 'connect-pending').props.disabled).toBe(true);
  const options = mount(find(panel, el => el.type === Field && el.props.label === 'options'))();
  const rowConnect = at => byClass(find(options, el => el.props?.['data-port'] === handle(at)), 'connect-pending').props;
  expect(rowConnect(key).disabled).toBe(true);
  expect(rowConnect(sibling).disabled).toBe(false);
  inspector(tree).props.data.choose({});
  const step = stepCard(render({ drafts: invalid }), 'read');
  const field = mount(find(step, el => el.type === Field && el.props.label === 'options'))();
  const socket = at => find(field, el => el.props?.type === 'target' && el.props?.id === handle(at)).props;
  expect(socket(path).isConnectable).toBe(false);
  expect(socket(key).isConnectable).toBe(false);
  expect(socket(sibling).isConnectable).toBe(true);
  await connect(edge(path));
  await connect(edge(key));
  render({ drafts: draft(path, 'Bad JSON') });
  await connect(edge(key));
  expect(call).not.toHaveBeenCalled();
  const deferred = Promise.withResolvers();
  call.mockImplementationOnce(async function* () { yield deferred.promise; });
  render({ drafts: draft(key, '') });
  const pending = connect(edge(key));
  expect(call).toHaveBeenCalledOnce();
  render({ drafts: invalid });
  const reply = { ...emptyReport, references: [{ from: pendingSource, path: key }] };
  deferred.resolve(reply);
  await pending;
  expect(onEdit).not.toHaveBeenCalled();
  expect(onConnected).not.toHaveBeenCalled();
  render({ drafts: { ...draft(sibling, 'Invalid sibling'), ...draft(path, 'Other workflow', handle(['steps', 'other'])) } });
  call.mockImplementationOnce(async function* () { yield reply; });
  await connect(edge(key));
  expect(onEdit.mock.lastCall[0](flow).steps.read.in.options).toEqual({ limit: '=inputs.page', other: 2 });
  expect(onConnected).toHaveBeenCalledOnce();
});

it('removes stale wires and protects edited literals from a delayed connection delete', async () => {
  const flow = { inputs: { budget: 'number' }, steps: { compare: { use: 'compare', in: { limit: '=inputs.budget' } } },
    outputs: { result: '=inputs.budget' } };
  const edit = vi.fn(), render = select(handle(['outputs']), { workflow: flow, onEdit: edit });
  const references = [['steps', 'compare', 'in', 'limit'], ['outputs', 'result']].map(path => ({ path, from: ['inputs', 'budget'] }));
  await check(render, { ...emptyReport, references });
  const changed = { ...flow, steps: { compare: { use: 'compare', in: { limit: 900 } } }, outputs: { result: '' } };
  for (const edge of drawing(render()).edges) {
    drawing(render()).onEdgeClick(null, edge);
    const remove = button(render(), 'Delete connection');
    const stale = render({ workflow: changed });
    expect(drawing(stale).edges).toHaveLength(0);
    expect(drawing(stale).nodes[0].data.report.references).toEqual([]);
    expect(button(stale, 'Delete connection')).toBeUndefined();
    expect(renderToStaticMarkup(stepCard(stale, 'compare'))).toContain('>900</span>');
    remove.props.onClick();
    expect(edit.mock.calls.at(-1)[0](changed)).toBe(changed);
    expect(hasUnwiredOutputs(changed)).toBe(false);
  }
  expect(edit).toHaveBeenCalledTimes(2);
  expect(edit.mock.calls[0][0](flow).steps.compare.in).not.toHaveProperty('limit');
  const disconnected = edit.mock.calls[1][0](flow);
  expect(disconnected.outputs.result).toBe('');
  expect(hasUnwiredOutputs(disconnected)).toBe(true);
});

it('keeps mixed nested input previews and hides only fully wired direct summaries', async () => {
  const values = { pair: { amount: '=spending.total', rate: 42 } };
  const flow = { steps: { spending: { use: 'sum' }, report: { use: 'report', in: { values, totals: { amount: '=spending.total' } } } } };
  const render = select(handle(['outputs']), { workflow: flow, onEdit: vi.fn() });
  const references = [['values', 'pair', 'amount'], ['totals', 'amount']].map(parts => ({
    path: ['steps', 'report', 'in', ...parts], from: ['spending', 'total'],
  }));
  await check(render, { ...emptyReport, references });
  const card = stepCard(render(), 'report');
  const parent = key => renderToStaticMarkup(find(card, el => el.type === Field && el.props.label === key));
  expect(parent('values')).toContain('rate: 42');
  expect(parent('values')).toContain('&quot;rate&quot;: 42');
  expect(parent('totals')).not.toContain('value-preview');
});

it('gives each nested wire one target, grouping repeated keys and placing overflow on the parent', async () => {
  const values = { first: ['=inputs.a', '=inputs.b'], second: '=inputs.b', third: '=inputs.a', fourth: '=inputs.a', fifth: ['=inputs.b', '=inputs.a'], sixth: '=inputs.a' };
  const number = { type: 'number', kind: 'number' };
  const flow = { inputs: { a: number, b: number }, steps: { report: { use: 'report', in: { values } } } };
  const path = ['steps', 'report', 'in', 'values'];
  const references = Object.entries(values).flatMap(([key, value]) => [value].flat().map((source, i) => ({
    path: Array.isArray(value) ? [...path, key, i] : [...path, key], from: source.slice(1).split('.'),
  })));
  const render = select(handle(['outputs']), { workflow: flow, onEdit: vi.fn() });
  await check(render, { ...emptyReport, references });
  const card = stepCard(render(), 'report'), html = renderToStaticMarkup(card);
  expect(html.match(/class="port sub-input-port"/g)).toHaveLength(4);
  expect(html).toContain('+3 more links');
  for (const ref of references) expect(html.split('data-handle="' + handle(ref.path) + '"')).toHaveLength(2);
  const first = renderToStaticMarkup(byClass(card, 'sub-input-port'));
  expect(first).toContain('· first');
  expect(first).toContain('← a');
  expect(first).toContain('title="=inputs.a, =inputs.b">+1</span>');
  expect(find(byClass(card, 'sub-input-port'), el => el.props?.id === handle(references[0].path)).props['data-type']).toBe('number');
  expect(first).toContain('data-handle="' + handle(references[0].path) + '"');
  expect(first).toContain('data-handle="' + handle(references[1].path) + '" style="visibility:hidden"');
  const parent = renderToStaticMarkup(find(card, el => el.type === Field));
  expect(parent).toContain('value-preview');
  expect(parent).toContain('data-handle="' + handle(references.at(-1).path) + '" style="visibility:hidden"');
  const record = { workflow: flow, steps: { report: { inputs: { values: { first: [500, 300], second: 0 } } } } };
  const run = stepCard(render({ record, onEdit: undefined }), 'report');
  expect(renderToStaticMarkup(run)).toContain('>0</span>');
  expect(renderToStaticMarkup(byClass(run, 'sub-input-port'))).not.toContain('500');

  byClass(card, 'sub-input-port').props.onClickCapture({ target: { closest: () => null }, stopPropagation() {} });
  const panel = mount(inspector(render())), tree = panel(), textarea = { focus: vi.fn() };
  const slot = { querySelector: selector => selector.includes('textarea') ? textarea : null };
  tree.props.ref.current = { querySelector: selector => selector === '[data-port="' + handle(path) + '"]' ? slot : null };
  panel.runEffects(deps => deps?.[0] === handle(['steps', 'report']));
  expect(textarea.focus).toHaveBeenCalledWith({ preventScroll: false });
});

it('routes long wires around intervening cards and spotlights hovered and selected connections in runs', async () => {
  const flow = { inputs: { page: 'text' }, steps: { read: { use: 'read', in: { url: '=inputs.page' } },
    print: { use: 'print', in: { text: '=read.body', url: '=inputs.page' } } } };
  const render = select(handle(['steps', 'read']), { workflow: flow, record: { id: 'run', workflow: flow } });
  await check(render, { ...emptyReport, references: [
    { path: ['steps', 'read', 'in', 'url'], from: ['inputs', 'page'] },
    { path: ['steps', 'print', 'in', 'text'], from: ['read', 'body'] },
    { path: ['steps', 'print', 'in', 'url'], from: ['inputs', 'page'] },
  ] });
  const rf = drawing(render()), [input, text, skip] = rf.edges;
  expect(skip.type).toBe('flow');
  expect(skip.className).toContain('skip-wire');
  const route = (data, targetX = 300) => rf.edgeTypes.flow({ sourceX: 0, sourceY: 50, targetX, targetY: 60, data }).props.path;
  expect(route(skip.data)).toContain('Q 24 ' + skip.data.laneY + ' ');
  expect(route({ ...skip.data, laneY: -100 })).toContain('Q 24 -100 ');
  expect(route({ ...skip.data, skipLane: -2, laneY: undefined })).toContain('Q 24 ' + (skip.data.obstacleBottom + 32) + ' ');
  expect(route({ ...skip.data, obstacleTop: 80, obstacleBottom: 160 })).toBe(route(input.data));
  expect(route({ ...skip.data, obstacleTop: -60, obstacleBottom: 30 })).toBe(route(input.data));
  for (const x of [-50, 56]) expect(route(skip.data, x)).toBe(route(input.data, x));
  const highlighted = () => drawing(render()).edges.filter(e => e.className.includes('highlighted')).map(e => e.id);
  expect(highlighted()).toEqual([input.id, text.id]);
  expect(skip.className).toContain('dimmed');
  rf.onNodeMouseEnter(null, { id: skip.target });
  expect(highlighted()).toEqual([text.id, skip.id]);
  rf.onNodeMouseLeave();
  rf.onEdgeMouseEnter(null, input);
  expect(highlighted()).toEqual([input.id]);
  rf.onEdgeMouseLeave();
  expect(highlighted()).toEqual([input.id, text.id]);
  rf.onEdgeClick(null, skip);
  expect(highlighted()).toEqual([skip.id]);
  const panel = byClass(render(), 'inspector');
  expect(renderToStaticMarkup(panel)).toContain('inputs.page</code> → <code>print.in.url');
  expect(button(panel, 'Delete connection')).toBeUndefined();
  closeInspector(byClass(panel, 'inspector-head'));
  expect(byClass(render(), 'inspector')).toBeUndefined();
  expect(drawing(render()).edges.every(edge => !/highlighted|dimmed/.test(edge.className))).toBe(true);
});

function connectionMarkup(render, path, props) {
  drawing(render(props)).onEdgeClick(null, { id: handle(path) });
  const html = renderToStaticMarkup(byClass(render(props), 'inspector'));
  expect(html).toContain('<h3>Connection</h3>');
  return html;
}

it('describes ordering wires and limits diagnostics to the selected connection target', async () => {
  const flow = { ...workflow, steps: { ...workflow.steps, send: { use: 'send', after: ['read'], in: { text: '=read.body' } } } };
  const render = select(handle(['steps', 'send']), { workflow: flow, onEdit: vi.fn() });
  const after = ['steps', 'send', 'after', 0], input = ['steps', 'send', 'in', 'text'], output = ['outputs', 'wired'];
  await check(render, { ...emptyReport, references: [input, output].map(path => ({ path, from: ['read', 'body'], bad: true })),
    problems: [
      { step: '(inline)/send', input: 'after', message: 'Invalid ordering' },
      { step: '(inline)/send', input: 'text', message: 'Invalid message' },
      { step: '(inline)', input: 'outputs.wired', message: 'Invalid return' },
    ] });
  const connection = path => {
    const html = connectionMarkup(render, path);
    expect(html.match(/class="problem"/g)).toHaveLength(1);
    return html;
  };
  expect(connection(after)).toMatch(/send runs after read.*Invalid ordering/);
  expect(connection(input)).toMatch(/read\.body.*send\.in\.text.*Invalid message/);
  expect(connection(output)).toMatch(/read\.body.*outputs\.wired.*Invalid return/);
  expect(connectionMarkup(render, after, { record: { workflow: flow } })).not.toContain('Invalid ordering');
});

it.each(['headers', 'do'])('isolates sibling wires under %s and includes problems on their parent', async key => {
  const fields = { good: '=read.body', bad: '=read.body' }, boxed = key === 'do';
  const value = boxed ? { use: 'deliver', in: fields } : fields;
  const flow = { steps: { ...workflow.steps, send: { use: 'send', in: { [key]: value } } } };
  const step = '(inline)/send', path = ['steps', 'send', 'in', key];
  const [good, bad] = Object.keys(fields).map(name => ({
    step: boxed ? step + '/do' : step, input: boxed ? name : 'headers.' + name,
    path: boxed ? [...path, 'in', name] : [...path, name], from: ['read', 'body'],
  }));
  for (const parent of [false, true]) {
    const render = select(handle(['steps', 'send']), { workflow: flow, onEdit: vi.fn() });
    const problems = [{ step: bad.step, input: bad.input, message: 'Bad sibling' }];
    if (parent) problems.push({ step, input: key, message: 'Bad parent' });
    await check(render, { ...emptyReport, references: [{ ...good, bad: parent }, { ...bad, bad: true }], problems });
    const html = connectionMarkup(render, good.path);
    expect(html).not.toContain('Bad sibling');
    expect(html.includes('Bad parent')).toBe(parent);
    expect(connectionMarkup(render, bad.path)).toContain('Bad sibling');
  }
});

it('shows unchecked notices only for wires without errors and hides both in history', async () => {
  const flow = { ...workflow, steps: { read: { use: 'read', in: { headers: { name: '=inputs.page', id: '=inputs.page' } } } } };
  const render = select(handle(['steps', 'read']), { workflow: flow, onEdit: vi.fn() });
  const [dashed, bad] = ['name', 'id'].map(key => ({
    path: ['steps', 'read', 'in', 'headers', key], from: ['inputs', 'page'], unchecked: true, bad: key === 'id',
  }));
  const step = '(inline)/read', record = { id: 'saved', workflow: flow };
  await check(render, { ...emptyReport, references: [dashed, bad],
    unchecked: [{ step, input: 'headers.name', message: 'Check name at runtime' }, { step, input: 'headers.id', message: 'Check id at runtime' }],
    problems: [{ step, input: 'headers.id', message: 'Invalid id' }] });
  expect(drawing(render()).edges.find(edge => edge.id === handle(dashed.path)).className).toContain('unchecked');
  const notice = connectionMarkup(render, dashed.path), error = connectionMarkup(render, bad.path);
  expect(notice).toContain('<p class="unchecked">Check name at runtime</p>');
  expect(notice).not.toMatch(/Check id at runtime|Invalid id/);
  expect(error).toContain('Invalid id');
  expect(error).not.toContain('unchecked');
  for (const { path } of [dashed, bad]) {
    expect(connectionMarkup(render, path, { record })).not.toMatch(/unchecked|problem|at runtime|Invalid id/);
  }
});

it('fits the routed lane margins for included connections only', () => {
  const tree = select(handle(['inputs']), { onEdit: vi.fn() })();
  const fit = find(tree, el => el.props?.ready !== undefined && el.props?.nodes);
  expect(fit.props.edges).toBe(drawing(tree).edges);
  const nodes = fit.props.nodes.slice(0, 2);
  const edge = (laneY, target = nodes[1].id) => ({ source: nodes[0].id, target, data: { skipLane: 1, laneY } });
  const render = mount(fit);
  render({ ready: true, nodes, edges: [edge(-500), edge(900), edge(2000, 'outside')] });
  render.runEffects(() => true);
  const box = { ...getNodesBounds(nodes), y: -514, height: 1428 };
  expect(setViewport).toHaveBeenCalledWith(getViewportForBounds(box, 1000, 700, 0.15, 1, 0.06));
});

it('jumps from diagnostics to the offending field and keeps the repair action separate', async () => {
  const secrets = vi.fn();
  const render = select(handle(['inputs']), { onEdit: vi.fn(), onManageSecrets: secrets });
  const problem = { step: '(inline)/read', input: 'key', message: 'Secret key is not stored' };
  await check(render, { ...emptyReport, problems: [problem], unchecked: [{ ...problem, step: 'other' }] });
  const row = byClass(render(), 'report-item'), link = byClass(row, 'report-link');
  expect(renderToStaticMarkup(link)).toContain(problem.message);
  expect(renderToStaticMarkup(link)).not.toContain('Open Secrets');
  expect(renderToStaticMarkup(row)).toContain('Open Secrets');
  expect(byClass(byClass(render(), 'unchecked'), 'report-link')).toBeUndefined();
  link.props.onClick();
  expect(inspector(render()).props.data).toMatchObject({ name: 'read', focus: ['steps', 'read', 'in', 'key'] });
  expect(secrets).not.toHaveBeenCalled();
});

it('reveals and focuses the report once for an unresolved problem request', () => {
  const render = select(handle(['inputs']), { onEdit: vi.fn() });
  const focusRequest = { id: 123, showReport: true };
  const panel = { open: false, focus: vi.fn(), scrollIntoView: vi.fn() };
  render({ focusRequest }).props.ref.current.querySelector = () => panel;
  render.runEffects(deps => deps?.[0] === focusRequest.id);
  render({ focusRequest });
  render.runEffects(deps => deps?.[0] === focusRequest.id);
  expect(panel.open).toBe(true);
  expect(panel.focus).toHaveBeenCalledOnce();
  expect(panel.scrollIntoView).toHaveBeenCalledOnce();
});

it('jumps between a linked field, its producer, and the owning Outputs card', () => {
  const flow = { ...workflow, steps: { ...workflow.steps, show: { use: 'show', in: { text: '=read.body' } } },
    outputs: { answer: '=read.body' } };
  const render = select(handle(['steps', 'show']), { workflow: flow, onEdit: vi.fn() });
  const field = find(mount(inspector(render()))(), el => el.type === Field);
  byClass(mount(field)(), 'ref-link').props.onClick();
  const producer = inspector(render());
  expect(producer.props.data.focus).toEqual(['read', 'body']);
  const html = renderToStaticMarkup(producer);
  expect(html).toContain('Output: answer');
  expect(html).not.toContain('Give this back');
  const label = find(mount(producer)(), el => el.props?.actions);
  byClass(label.props.actions, 'exposed-link').props.onClick();
  expect(inspector(render()).props).toMatchObject({ id: boundaryCardNodeId('outputs', 'out2'), data: { focus: ['outputs', 'answer'] } });
  const output = find(boundary(render()), el => el.props?.path?.[1] === 'answer');
  byClass(mount(output)(), 'ref-link').props.onClick();
  expect(inspector(render()).props.data.focus).toEqual(['read', 'body']);
});

it('offers pending connections on step inputs and workflow outputs and cancels a late check', async () => {
  const edit = vi.fn(), connected = vi.fn(), pendingSource = ['read', 'body'];
  const render = select(handle(['steps', 'read']), { catalog: [{ name: 'read', inputs: { text: 'text' } }],
    onEdit: edit, pendingSource, onConnected: connected });
  const tree = render();
  expect(byClass(tree, 'canvas').props['data-pending-source']).toBe('');
  expect(renderToStaticMarkup(inspector(tree))).toMatch(/Connect =read.body.*Connect here/);
  inspector(tree).props.data.choose({ ids: [handle(['outputs'])] });
  const connect = byClass(boundary(render()), 'connect-pending');
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  call.mockImplementationOnce(async function* () {
    await waiting;
    yield { ...emptyReport, references: [{ from: pendingSource, path: ['outputs', 'wired'] }] };
  });
  const pending = connect.props.onClick();
  expect(byClass(boundary(render()), 'connect-pending').props.disabled).toBe(true);
  button(render(), 'Cancel').props.onClick();
  release();
  await pending;
  expect(connected).toHaveBeenCalledOnce();
  expect(edit).not.toHaveBeenCalled();
});

it('ignores pending values at the after socket', () => {
  const tree = select(handle(['outputs']), { onEdit: vi.fn(), pendingSource: ['read', 'body'] })();
  const flow = find(tree, el => el.type === ReactFlow).props;
  const node = flow.nodes.find(node => node.data.name === 'read');
  const wire = vi.fn();
  const card = mount({ type: flow.nodeTypes.step, props: { ...node, data: { ...node.data, wire } } })();
  const after = find(card, el => el.props?.id === handle(['steps', 'read', 'after']));
  expect(after.props.isConnectable).toBe(false);
  after.props.onClickCapture({ stopPropagation: vi.fn() });
  expect(wire).not.toHaveBeenCalled();
});

it('restores a cleared selection or an edge on return, giving explicit run picks priority', () => {
  const read = handle(['steps', 'read']), send = handle(['steps', 'send']);
  const edge = handle(['steps', 'send', 'after', 0]);
  const flow = { ...workflow, steps: { ...workflow.steps, send: { use: 'send', after: ['read'] } } };
  const run = { id: 'run-1', workflow: flow, state: 'failed', steps: { read: { state: 'failed' } } };
  const render = select(read, { workflow: flow, onEdit: vi.fn() });
  const transition = record => {
    render({ record });
    // Run the selection effects for a change of run or selected IDs.
    render.runEffects(deps => deps?.includes(run.id) || Array.isArray(deps?.[2]));
    return find(render({ record }), el => el.type === ReactFlow).props;
  };
  transition().onPaneClick();
  transition();
  expect(transition(run).nodes.find(node => node.selected).id).toBe(read);
  expect(transition().nodes.some(node => node.selected)).toBe(false);
  transition().onEdgeClick(null, { id: edge });
  transition();
  transition(run);
  expect(transition().edges.find(item => item.selected).id).toBe(edge);
  transition(run).onNodeClick({ target: { closest: () => null } }, { id: send });
  expect(transition().nodes.find(node => node.selected).id).toBe(send);
});

const noModifiers = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };

it('keeps the inspector inert and leaves run form shortcuts and native copy to the browser', async () => {
  const edit = vi.fn(), listeners = {};
  const render = select(handle(['steps', 'read']), { onEdit: edit, runInputsOpen: true });
  await check(render);
  expect(renderToStaticMarkup(inspector(render()))).toContain('inert=""');
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  render.runEffects(deps => !deps);
  const preventDefault = vi.fn(), target = { closest: selector => selector === '#run-inputs' };
  for (const key of ['Delete', 'Backspace', 'ArrowRight', 'Escape']) listeners.keydown({ ...noModifiers, key, target, preventDefault });
  const outside = { closest: () => null };
  listeners.keydown({ ...noModifiers, key: 'Escape', target: outside, preventDefault });
  expect(inspector(render()).props.data.name).toBe('read');
  expect(edit).not.toHaveBeenCalled();
  const copy = { type: 'copy', target: outside, clipboardData: { setData: vi.fn() }, preventDefault };
  vi.stubGlobal('window', { getSelection: () => 'some text' });
  listeners.copy(copy);
  expect(preventDefault).not.toHaveBeenCalled();
  expect(copy.clipboardData.setData).not.toHaveBeenCalled();
  window.getSelection = () => '';
  listeners.copy(copy);
  expect(copy.clipboardData.setData).toHaveBeenCalledOnce();
});

it('leaves the clipboard alone for drawer targets, drawer focus and a fully covered canvas', async () => {
  const edit = vi.fn(), listeners = {}, preventDefault = vi.fn();
  const render = select(handle(['steps', 'read']), { onEdit: edit, runInputsOpen: true });
  await check(render);
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  const inside = { closest: selector => selector === '#run-inputs' }, outside = { closest: () => null };
  const clipboardData = { getData: vi.fn(), setData: vi.fn() };
  for (const [target, focused, canvasCovered] of [[inside, outside, false], [outside, inside, false], [outside, outside, true]]) {
    document.activeElement = focused;
    expect(render({ canvasCovered }).props.inert).toBe(canvasCovered || undefined);
    render.runEffects(deps => !deps);
    for (const type of ['copy', 'cut', 'paste']) listeners[type]({ type, target, clipboardData, preventDefault });
    if (canvasCovered) listeners.keydown({ ...noModifiers, key: 'Delete', target, preventDefault });
  }
  expect(clipboardData.getData).not.toHaveBeenCalled();
  expect(clipboardData.setData).not.toHaveBeenCalled();
  expect(preventDefault).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
});

it('leaves vertical arrows to a scrolling inspector while horizontal arrows still walk steps', () => {
  const listeners = {}, preventDefault = vi.fn();
  const flow = { steps: { read: { use: 'read' }, send: { use: 'send' } },
    view: { positions: { [handle(['steps', 'read'])]: { x: 0, y: 0 }, [handle(['steps', 'send'])]: { x: 300, y: 300 } } } };
  const render = select(handle(['steps', 'read']), { onEdit: vi.fn(), workflow: flow });
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  render();
  render.runEffects(deps => !deps);
  const target = { closest: selector => selector === '.inspector' && { scrollHeight: 500, clientHeight: 200 } };
  listeners.keydown({ ...noModifiers, key: 'ArrowDown', target, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  listeners.keydown({ ...noModifiers, key: 'ArrowRight', target, preventDefault });
  expect(inspector(render()).props.data.name).toBe('send');
});

it.each(['expose', 'drop'])('protects a defaulted object against %s before checking and at commit', async action => {
  const edit = vi.fn(), path = ['steps', 'send', 'in', 'options'], child = [...path, 'limit'];
  const drafts = { [handle(child)]: { path: child, error: 'Enter a number.' } };
  const port = { kind: 'object', default: { limit: 2 } };
  const flow = { ...workflow, steps: { ...workflow.steps, send: { use: 'send' } } };
  const render = select(handle(['steps', 'send']), { onEdit: edit, workflow: flow,
    catalog: [...catalog, { name: 'send', inputs: { options: port } }] });
  await check(render);
  call.mockClear();
  const tree = render(), source = ['read', 'body'];
  const expose = inspector(tree).props.data.exposePort;
  const fromHandle = { type: 'source', nodeId: handle(['steps', 'read']), id: handle(source) };
  tree.props.ref.current.contains = () => true;
  getInternalNode.mockReturnValue({ internals: { handleBounds: { source: [fromHandle] } } });
  document.elementFromPoint = () => ({ matches: () => false, closest: selector => selector === '.react-flow__node' && {
    getAttribute: () => handle(['steps', 'send']),
  } });
  const start = () => action === 'expose' ? expose({ type: 'target', path, port })
    : drawing(tree).onConnectEnd({ type: 'pointerup', clientX: 100, clientY: 80 }, { fromHandle });
  render({ drafts });
  await start();
  expect(call).not.toHaveBeenCalled();
  expect(byClass(render({ drafts }), 'notice').props.children).toBe('Finish or clear active edits first');
  const reply = { ...emptyReport, references: [{ path, from: action === 'drop' ? source : ['inputs', 'options'] }] };
  const delayed = Promise.withResolvers(), started = Promise.withResolvers();
  if (action === 'drop') call.mockImplementationOnce(async function* () { yield reply; });
  call.mockImplementationOnce(async function* () { started.resolve(); yield delayed.promise; });
  render({ drafts: {} });
  const pending = start();
  await started.promise;
  render({ drafts });
  delayed.resolve(reply);
  await pending;
  expect(edit).not.toHaveBeenCalled();
  expect(byClass(render({ drafts }), 'notice').props.children).toBe('Finish or clear active edits first');
});

it('probes all unfilled ports on a card drop, commits a single match and offers a choice for multiple matches', async () => {
  const edit = vi.fn(), source = ['read', 'body'];
  const flow = { ...workflow, steps: { ...workflow.steps, send: { use: 'send', in: { keep: false } } } };
  const render = select(handle(['steps', 'read']), { onEdit: edit, workflow: flow,
    catalog: [...catalog, { name: 'send', inputs: { keep: 'bool', first: 'number', second: 'text' } }] });
  const tree = render();
  const fromHandle = { type: 'source', nodeId: handle(['steps', 'read']), id: handle(source) };
  tree.props.ref.current.contains = () => true;
  getInternalNode.mockReturnValue({ internals: { handleBounds: { source: [fromHandle] } } });
  const onto = (id, onHandle = false) => {
    document.elementFromPoint = () => ({
      matches: () => false,
      closest: selector => selector === '.react-flow__handle' ? onHandle : { getAttribute: () => id },
    });
    return drawing(render()).onConnectEnd({ type: 'pointerup', clientX: 200, clientY: 150 }, { fromHandle });
  };
  await onto(fromHandle.nodeId, true);
  expect(byClass(render(), 'notice')).toBeUndefined();
  await onto(fromHandle.nodeId);
  expect(byClass(render(), 'notice').props.children).toBe('Connect to another step or Outputs card.');
  await onto(handle(['steps', 'send']));
  expect(byClass(render(), 'notice').props.children).toBe('Wait for checking to finish before connecting.');
  expect(call).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
  await check(render);
  call.mockClear();
  const accepts = path => ({ ...emptyReport, references: [{ path, from: source }] });
  call.mockImplementationOnce(async function* () { yield emptyReport; })
    .mockImplementationOnce(async function* () { yield accepts(['steps', 'send', 'in', 'second']); })
    .mockImplementationOnce(async function* () { yield accepts(['steps', 'send', 'in', 'second']); })
    .mockImplementationOnce(async function* () { yield accepts(['outputs', 'body']); });
  await onto(handle(['steps', 'send']));
  expect(call).toHaveBeenCalledTimes(3);
  expect(edit.mock.calls[0][0](flow).steps.send.in).toEqual({ keep: false, second: '=read.body' });
  await onto(boundaryCardNodeId('outputs', 'out2'));
  const exposed = edit.mock.calls[1][0](flow);
  expect(exposed.outputs.body).toBe('=read.body');
  expect(boundaryCards(exposed, 'outputs').find(card => card.cardId === 'out2').ports).toContain('body');
  await onto(handle(['inputs']));
  expect(byClass(render(), 'notice').props.children).toBe('Outputs cannot connect into Inputs.');
  expect(edit).toHaveBeenCalledTimes(2);
  // The next drop starts from the original flow, without either accepted edit.
  await check(render);
  call.mockImplementation(async function* (_, trial) {
    const port = Object.keys(trial.steps.send.in).find(key => key !== 'keep');
    yield accepts(['steps', 'send', 'in', port]);
  });
  await onto(handle(['steps', 'send']));
  const picker = () => byClass(render(), 'drop-picker');
  expect(picker().props.role).toBe('listbox');
  expect(renderToStaticMarkup(picker())).toMatch(/first.*number.*second.*text/);
  const key = (key, modifiers) => picker().props.onKeyDown({ key, ...modifiers, stopPropagation() {}, preventDefault() {} });
  const listeners = {}, focus = vi.fn();
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  render.runEffects(deps => !deps);
  const target = { closest: selector => selector === '.drop-picker' };
  const preventDefault = vi.fn(), clipboardData = { getData: vi.fn() };
  for (const key of ['Backspace', 'Delete']) listeners.keydown({ ...noModifiers, key, target, preventDefault });
  listeners.paste({ type: 'paste', target, clipboardData, preventDefault });
  expect(clipboardData.getData).not.toHaveBeenCalled();
  expect(preventDefault).not.toHaveBeenCalled();
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) key('Enter', { [modifier]: true });
  expect(edit).toHaveBeenCalledTimes(2);
  const pointer = { clientX: 15, clientY: 30 };
  picker().props.children[0].props.onPointerMove(pointer);
  key('ArrowUp');
  picker().props.children[0].props.onPointerMove(pointer);
  expect(picker().props.children[1].props['aria-selected']).toBe(true);
  picker().props.children[0].props.onPointerMove({ ...pointer, clientY: 31 });
  expect(picker().props.children[0].props['aria-selected']).toBe(true);
  const query = tree.props.ref.current.querySelector;
  tree.props.ref.current.querySelector = selector => selector === '.react-flow' ? { focus } : query(selector);
  key('Escape');
  expect(focus).toHaveBeenCalledOnce();
  expect(picker()).toBeUndefined();
  await onto(handle(['steps', 'send']));
  key('Tab');
  expect(picker()).toBeUndefined();
  await onto(handle(['steps', 'send']));
  const choice = picker().props.children[0].props.onClick;
  const path = ['steps', 'send', 'in', 'first'];
  render({ drafts: { [handle(path)]: { path, error: 'Invalid value' } } });
  call.mockClear();
  await choice();
  expect(call).not.toHaveBeenCalled();
  expect(byClass(render(), 'notice').props.children).toBe('Finish or clear active edits first');
  expect(picker()).toBeUndefined();
  await onto(handle(['steps', 'send']));
  picker().props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
  expect(picker()).toBeUndefined();
  await onto(handle(['steps', 'send']));
  expect(edit).toHaveBeenCalledTimes(2);
  key('ArrowDown');
  await key('Enter');
  expect(edit.mock.calls[2][0](flow).steps.send.in).toEqual({ keep: false, second: '=read.body' });
  expect(picker()).toBeUndefined();
});

it('cancels card checks on Escape with Inputs open or closed and on either drawer transition', async () => {
  const edit = vi.fn(), id = handle(['steps', 'read']), source = ['read', 'body'];
  const flow = { steps: { ...workflow.steps, send: { use: 'send' } } };
  const render = select(id, { workflow: flow, onEdit: edit, catalog: [...catalog, { name: 'send', inputs: { text: 'text' } }] });
  await check(render);
  const tree = render(), listeners = {};
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  tree.props.ref.current.contains = () => true;
  const fromHandle = { type: 'source', nodeId: id, id: handle(source) };
  getInternalNode.mockReturnValue({ internals: { handleBounds: { source: [fromHandle] } } });
  document.elementFromPoint = () => ({ matches: () => false, closest: selector => selector === '.react-flow__node' && {
    getAttribute: () => handle(['steps', 'send']),
  } });
  for (const runInputsOpen of [false, true]) for (const toggle of [false, true]) {
    const draw = () => render({ runInputsOpen });
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    call.mockImplementationOnce(async function* () {
      await waiting;
      yield { ...emptyReport, references: [{ from: source, path: ['steps', 'send', 'in', 'text'] }] };
    });
    const pending = drawing(draw()).onConnectEnd({ type: 'pointerup' }, { fromHandle });
    expect(inspector(draw()).props.data.notice.checking).toBe(true);
    expect(byClass(draw(), 'notice')).toBeUndefined();
    if (toggle) render({ runInputsOpen: !runInputsOpen });
    else {
      render.runEffects(deps => !deps);
      const preventDefault = vi.fn();
      listeners.keydown({ ...noModifiers, key: 'Escape', target: { closest: () => null }, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    release();
    await pending;
    const after = render({ runInputsOpen: toggle ? !runInputsOpen : runInputsOpen });
    expect(inspector(after).props.id).toBe(id);
    expect(inspector(after).props.data.notice).toBeNull();
    expect(edit).not.toHaveBeenCalled();
    expect(byClass(after, 'drop-picker')).toBeUndefined();
  }
});

it('groups icon-only expand and close actions with the editable step or card title', () => {
  for (const path of [['steps', 'read'], ['inputs'], ['outputs']]) {
    const id = handle(path), render = select(id, { onEdit: vi.fn() });
    for (const open of [false, true]) {
      const tree = render(), head = byClass(mount(inspector(tree))(), 'inspector-head');
      expect(renderToStaticMarkup(head)).toContain(path[0] === 'steps' ? 'aria-label="Step name"' : 'aria-label="Card title"');
      const actions = byClass(head, 'inspector-actions'), toggle = byClass(actions, 'expand-card');
      const label = open ? 'Collapse on canvas' : 'Expand on canvas';
      expect(toggle.props).toMatchObject({ title: label, 'aria-label': label, 'aria-pressed': open,
        children: { type: Icon, props: { name: open ? 'collapse' : 'expand' } } });
      const iconButton = renderToStaticMarkup(toggle);
      expect(iconButton).toContain('<path d="');
      expect(cardMarkup(tree, id)).toContain(iconButton);
      if (open) closeInspector(actions);
      else toggle.props.onClick({ stopPropagation() {} });
    }
    expect(inspector(render())).toBeUndefined();
  }
});

it.each(['inputs', 'outputs'])('explains empty %s only in the inspector and offers a single add action', kind => {
  const id = handle([kind]), render = select(id, { workflow: { steps: workflow.steps }, onEdit: vi.fn() });
  const panel = inspector(render()), html = renderToStaticMarkup(panel);
  const add = kind === 'inputs' ? '+ Add input' : '+ Add output';
  expect(html).not.toContain('inspector-kind');
  expect(html).toContain(kind === 'inputs' ? 'Add an input to ask for a value' : 'Add an output to give back a value');
  expect(html).toMatch(/class="empty-state".*class="add-port/);
  expect(html.match(/\+ Add (?:input|output)/g)).toEqual([add]);
  expect(html).not.toContain('+ New');
  panel.props.data.toggle();
  const card = cardMarkup(render(), id);
  expect(card).toContain(add);
  expect(card).not.toMatch(/empty-state|\+ New/);
});

it.each(['inputs', 'outputs'])('identifies a renamed %s card and removes it from the header when empty', kind => {
  const flow = { ...workflow, view: { cards: { [kind]: [{ id: 'extra', title: 'Settings', ports: [] }] } } };
  const edit = vi.fn(), render = select(boundaryCardNodeId(kind, 'extra'), { workflow: flow, onEdit: edit });
  const header = byClass(mount(inspector(render()))(), 'inspector-head');
  expect(renderToStaticMarkup(header)).toMatch(/value="Settings".*inspector-kind/);
  expect(renderToStaticMarkup(byClass(header, 'inspector-kind'))).toContain(kind === 'inputs' ? 'Inputs card' : 'Outputs card');
  const remove = find(header, el => el.props?.['aria-label'] === 'Remove Settings card');
  expect(remove.props.title).toBe('Remove empty card');
  remove.props.onClick({ stopPropagation() {} });
  expect(boundaryCards(edit.mock.calls[0][0](flow), kind)).toHaveLength(1);
});

it('keeps object subports and output socket hints on the expanded canvas only', () => {
  const flow = { inputs: { options: { kind: 'object', type: 'object', fields: { count: { kind: 'number', type: 'number' } } } },
    steps: workflow.steps, outputs: { result: '' } };
  for (const kind of ['inputs', 'outputs']) {
    const id = handle([kind]), render = select(id, { workflow: flow, onEdit: vi.fn() });
    const { data } = inspector(render()).props;
    if (kind === 'outputs') data.markUnwired('result', true);
    data.toggle();
    const tree = render(), panel = renderToStaticMarkup(inspector(tree)), card = cardMarkup(tree, id);
    if (kind === 'inputs') {
      expect(panel).not.toContain('sub-port');
      expect(card).toMatch(/sub-port.*type-dot.*count/);
    } else {
      expect(panel).toContain('Connect step output');
      expect(panel).not.toContain('or drag a line to the dot');
      expect(card).toMatch(/Connect step output.*or drag a line to the dot/);
    }
  }
});

it('keeps the optional marker on a default without repeating the input type', () => {
  const flow = { inputs: { page: { type: 'text', optional: true } } };
  const tree = select(handle(['inputs']), { workflow: flow, onEdit: vi.fn() })();
  const port = renderToStaticMarkup(byClass(boundary(tree), 'inspector-port'));
  expect(port).toContain('<span title="Default">Default</span><small>optional</small>');
  expect(port).not.toContain('type-dot');
});

it.each(['inputs', 'outputs'])('lists only existing %s groups and creates a card from the footer', kind => {
  const edit = vi.fn(), render = select(handle([kind]), { onEdit: edit });
  const ports = boundary(render()), cards = boundaryCards(workflow, kind);
  const group = find(ports, el => el.type === 'select' && el.props['aria-label'] === 'Card group');
  expect(group.props.children).toMatchObject(cards.map(card => ({ type: 'option', props: { value: card.cardId } })));
  expect(renderToStaticMarkup(group)).not.toContain('+ New');
  const footer = byClass(ports, 'card-controls'), create = find(footer, el => el.type === 'button');
  expect(renderToStaticMarkup(footer).match(/\+ New \w+ card/g)).toEqual(['+ New ' + cards[0].title + ' card']);
  const stopPropagation = vi.fn();
  create.props.onClick({ stopPropagation });
  expect(stopPropagation).toHaveBeenCalledOnce();
  const next = edit.mock.calls[0][0](workflow), added = boundaryCards(next, kind);
  expect(added).toMatchObject([...cards, { ports: [] }]);
  expect(inspector(render({ workflow: next })).props).toMatchObject({ id: added.at(-1).nodeId, data: { focus: 'title' } });
});

it('edits each boundary in the inspector with compact cards, moves, type and output pickers', () => {
  for (const kind of ['inputs', 'outputs']) {
    const input = kind === 'inputs', title = input ? 'Inputs' : 'Outputs';
    const id = boundaryCardNodeId(kind, input ? 'in2' : 'out2');
    const render = select(id, { onEdit: vi.fn() });
    const tree = render(), inspector = find(tree, el => el.props?.inspector);
    expect(inspector.props.data.open).toBe(false);
    const html = renderToStaticMarkup(inspector);
    expect(html).toContain('inspector editor-inspector');
    expect(html).toContain('aria-label="Card title"');
    const port = renderToStaticMarkup(byClass(boundary(tree), 'inspector-port'));
    expect(port).toMatch(input ? /aria-label="Name".*aria-label="Input type".*>Default<.*aria-label="Card group"/
      : /aria-label="Name".*>Value<.*aria-label="Card group"/);
    expect(port).not.toMatch(/type-dot|(?:Default|Value)<\/span><small/);
    expect(html).toMatch(/class="add-port.*class="card-controls/);
    expect(html).not.toContain('aria-label="Remove ');
    expect(html).toContain('+ New ' + title + ' card');
    expect(html).toContain('Move to ' + title);
    expect(html).toContain(input ? 'aria-label="Input type"' : 'aria-label="JSON value"');
    expect(html).toContain(input ? 'Custom…' : '&quot;&quot;');
    inspector.props.data.toggle();
    expect(find(render(), el => el.props?.inspector).props.data.open).toBe(true);
    inspector.props.data.remove();
    const next = inspector.props.data.edit.mock.calls[0][0](workflow);
    expect(next[kind]).toEqual(workflow[kind]);
    expect(boundaryCards(next, kind)).toHaveLength(1);
    expect(byClass(render(), 'info').props.children).toBe('Moved 1 port to ' + title + '. Press Undo to restore.');
    expect(find(render(), el => el.props?.inspector).props.id).toBe(handle([kind]));
  }
});

it('protects populated primary boundaries and promotes a pinned secondary when the primary is empty', () => {
  const id = handle(['inputs']), edit = vi.fn();
  const render = select(id, { onEdit: edit });
  expect(inspector(render()).props.data.remove()).toBe(false);
  expect(edit).not.toHaveBeenCalled();
  expect(byClass(render(), 'info').props.children).toBe('Delete ports individually in the inspector.');
  const empty = { ...workflow, inputs: { page: 'text' } };
  const flow = drawing(render({ workflow: empty }));
  const secondary = flow.nodes.find(node => node.data.title === 'Settings');
  secondary.data.toggle();
  const header = byClass(mount(inspector(render({ workflow: empty })))(), 'inspector-head');
  const remove = find(header, el => el.props?.['aria-label'] === 'Remove Inputs card');
  expect(remove.props.title).toContain('Promote Settings');
  remove.props.onClick({ stopPropagation() {} });
  const next = edit.mock.calls[0][0](empty);
  expect(boundaryCards(next, 'inputs')).toMatchObject([{ title: 'Settings', ports: ['page'] }]);
  expect(inspector(render({ workflow: next })).props.data.open).toBe(true);
});

it('adds a port from a compact empty boundary and focuses its name', () => {
  const edit = vi.fn(), empty = { steps: workflow.steps };
  const render = select(handle(['steps', 'read']), { workflow: empty, onEdit: edit });
  const flow = drawing(render()), node = flow.nodes.find(node => node.data.kind === 'outputs');
  const card = mount({ type: flow.nodeTypes.step, props: node })();
  expect(card.props.className).toContain('empty-boundary');
  expect(find(card, el => el.type === 'strong').props.children).toBe('Outputs');
  byClass(card, 'add-boundary-port').props.onClick({ stopPropagation() {} });
  const next = edit.mock.calls[0][0](empty);
  expect(next.outputs).toEqual({ value: '' });
  expect(inspector(render({ workflow: next })).props.data.focus).toEqual(['port-name', 'value']);
});

it('keeps expanded steps open across selection changes, remaps a rename and allows collapse while unselected', () => {
  const edit = vi.fn(), render = select(handle(['steps', 'read']), { onEdit: edit });
  const step = inspector(render()).props.data;
  step.toggle();
  step.renameStep('read', 'fetch');
  const next = edit.mock.calls[0][0](workflow);
  const renamed = inspector(render({ workflow: next })).props.data;
  expect(renamed.open).toBe(true);
  renamed.choose({ ids: [handle(['outputs'])] });
  const flow = drawing(render({ workflow: next }));
  const node = flow.nodes.find(node => node.data.name === 'fetch');
  expect(node.data).toMatchObject({ active: false, open: true });
  const card = mount({ type: flow.nodeTypes.step, props: node })();
  expect(card.props.onClick).toBeUndefined();
  const toggle = byClass(card, 'expand-card');
  expect(toggle.props.title).toBe('Collapse on canvas');
  toggle.props.onClick({ stopPropagation() {} });
  expect(drawing(render({ workflow: next })).nodes.find(item => item.id === node.id).data.open).toBe(false);
});

it('selects a pinned card without blurring its control and fits its current dimensions', () => {
  const id = handle(['steps', 'read']), render = select(id, { onEdit: vi.fn() });
  const size = () => find(render(), el => el.props?.ready !== undefined && el.props?.nodes).props.nodes.find(node => node.id === id).measured;
  const collapsed = size();
  inspector(render()).props.data.toggle();
  const expanded = { width: cardGeometry.open, height: 640 };
  nodeLookup.set(id, { measured: expanded });
  expect(size()).toEqual(expanded);
  inspector(render()).props.data.choose({ ids: [handle(['outputs'])] });
  const input = { blur: vi.fn(), closest: selector => selector === '.react-flow__node' ? { getAttribute: () => id } : null };
  document.activeElement = input;
  drawing(render()).onNodeClick({ target: input }, { id });
  expect(input.blur).not.toHaveBeenCalled();
  expect(inspector(render()).props.id).toBe(id);
  inspector(render()).props.data.toggle();
  expect(size()).toEqual(collapsed);
});

it('passes the missing secret name to Secrets and reattaches an invalid JSON draft on mount', () => {
  const onSecrets = vi.fn();
  DiagnosticAction({ message: 'Secret "token" is not stored', onSecrets }).props.onClick();
  expect(onSecrets).toHaveBeenCalledWith('token');
  const path = ['steps', 'read', 'in', 'options'], id = handle(path);
  const saved = { path, text: '{"title":', error: 'Incomplete JSON', shape: 'object', controlKind: 'json', detached: true };
  const onDraftChange = vi.fn(), render = mount(<Field path={path} port={{ kind: 'object' }} value={{}}
    drafts={{ [id]: saved }} onDraftChange={onDraftChange} onChange={vi.fn()} />);
  const field = render(), control = find(field, el => el.type === 'textarea');
  expect(control.props.value).toBe(saved.text);
  expect(renderToStaticMarkup(field)).toContain(saved.error);
  control.props.ref.current = { setCustomValidity: vi.fn() };
  render.runEffects(deps => deps?.length === 0);
  expect(control.props.ref.current.setCustomValidity).toHaveBeenCalledWith(saved.error);
  expect(onDraftChange.mock.calls[0][0]).toBe(id);
  expect(onDraftChange.mock.calls[0][1](saved)).toEqual({ ...saved, detached: false });
});

it('checks an input default against the root input and workflow name while preserving its draft path', async () => {
  const flow = { inputs: { fn: { type: 'node() gives text', kind: 'node' } }, steps: {} };
  const edit = vi.fn();
  const render = select(handle(['inputs']), { workflow: flow, workflowName: 'A', onEdit: edit,
    catalog: [{ name: 'A' }, { name: 'callsA' }, { name: 'safe' }] });
  const step = find(render(), el => el.props?.inspector);
  const ports = mount(find(mount(step)(), el => el.props?.fieldProps && el.props?.data))();
  const field = find(ports, el => el.type === Field);
  expect(field.props.path).toEqual(['inputs', 'fn', 'default']);
  call.mockImplementation(async function* () { yield { kind: 'box', candidates: [{ name: 'safe', status: 'ready' }] }; });
  const draw = mount(field);
  const picker = () => find(draw(), el => el.props?.fits);
  await vi.waitFor(() => expect(picker().props.fits.state).toBe('ready'));
  expect(call).toHaveBeenCalledWith('fits', flow, ['in', 'fn'], 'A');
  const menu = mount(picker());
  find(menu(), el => el.props?.['aria-label'] === 'Node in box').props.onClick();
  const html = renderToStaticMarkup(menu());
  expect(html).toContain('safe');
  expect(html).not.toMatch(/>A<|callsA/);
  const drop = name => find(draw(), el => el.props?.onDrop).props.onDrop({
    dataTransfer: { getData: () => name }, preventDefault() {}, stopPropagation() {},
  });
  drop('A'); drop('callsA');
  expect(edit).not.toHaveBeenCalled();
  drop('safe');
  expect(edit.mock.calls[0][0](flow).inputs.fn.default).toEqual({ use: 'safe' });
});

it('checks a nested default box against the root input path and rejects dropping the workflow itself', async () => {
  const node = { type: 'node() gives text', kind: 'node' };
  const flow = { inputs: { fn: { ...node, default: { use: 'wrap' } } }, steps: {} };
  const edit = vi.fn();
  const render = select(handle(['inputs']), { workflow: flow, workflowName: 'a', onEdit: edit,
    catalog: [{ name: 'a' }, { name: 'wrap', inputs: { g: node } }] });
  const step = find(render(), el => el.props?.inspector);
  const ports = mount(find(mount(step)(), el => el.props?.fieldProps && el.props?.data))();
  call.mockImplementation(async function* () { yield { kind: 'box', candidates: [] }; });
  const parent = mount(find(ports, el => el.type === Field))();
  const child = find(parent, el => el.type === Field && el.props.label === 'g');
  expect(child.props.path).toEqual(['inputs', 'fn', 'default', 'in', 'g']);
  const draw = mount(child);
  await vi.waitFor(() => expect(find(draw(), el => el.props?.fits).props.fits.state).toBe('ready'));
  expect(call).toHaveBeenCalledWith('fits', flow, ['in', 'fn', 'in', 'g'], 'a');
  find(draw(), el => el.props?.onDrop).props.onDrop({
    dataTransfer: { getData: () => 'a' }, preventDefault() {}, stopPropagation() {},
  });
  expect(edit).not.toHaveBeenCalled();
});

it('keeps the fits path through list indices and object fields', () => {
  const port = { kind: 'list', item: { kind: 'object', fields: { g: { kind: 'node' } } } };
  const list = mount(<Field path={['inputs', 'fn', 'default']} fitsPath={['in', 'fn']} port={port} value={[{}]} />)();
  const row = mount(find(list, el => el.type === Field))();
  expect(find(row, el => el.type === Field).props.fitsPath).toEqual(['in', 'fn', '0', 'g']);
});

it('keeps step results in a single editor and filters recorded values to the selected input card', async () => {
  const id = handle(['steps', 'read']), values = { page: 'home', key: 'private' };
  const record = { workflow, inputs: values, steps: { read: { state: 'done', inputs: {}, outputs: { body: 'hello' } } } };
  const render = select(id, { workflow: { ...workflow, outputs: {} }, onEdit: vi.fn(), onRunPart: vi.fn(), stepRun: { step: 'read', record } });
  await check(render, { ...emptyReport, problems: [{ step: '(inline)/read', input: 'use', message: 'Check this node' }] });
  const editor = render(), result = renderToStaticMarkup(inspector(editor));
  expect(result).toMatch(/node-doc">Read a page.*class="problem".*Check this node.*step-note-input.*Step Result/);
  expect(result).toMatch(/Run to here.*Returned.*hello.*Received.*Give this back/);
  expect(result).toMatch(/<h3 tabindex="-1">Step Result.*value-kv.*value-scalar.*hello.*<details class="step-result-received"><summary>Received<\/summary>.*<h4>Inputs/);
  expect(find(editor, el => el.props?.className === 'inspector step-result')).toBeUndefined();
  const run = select(boundaryCardNodeId('inputs', 'in2'), { record })();
  const html = renderToStaticMarkup(find(run, el => el.type === 'aside'));
  expect(html).toMatch(/Settings.*home/);
  expect(html).not.toContain('private');
});

it('uses text-only Dismiss buttons for embedded and standalone step results', () => {
  const dismiss = vi.fn(), stepRun = { step: 'read', id: 'preview' };
  const render = select(handle(['steps', 'read']), { onEdit: vi.fn(), stepRun, onDismissStepRun: dismiss });
  for (const type of ['section', 'aside']) {
    const tree = render(), result = byClass(tree, 'step-result');
    expect(result.type).toBe(type);
    const header = byClass(result, 'step-result-head');
    expect(renderToStaticMarkup(header)).not.toContain('<svg');
    button(header, 'Dismiss').props.onClick();
    if (type === 'section') drawing(tree).onPaneClick();
  }
  expect(dismiss).toHaveBeenCalledTimes(2);
});

it('labels the plugin node and shows empty boundaries without duplicate headings', () => {
  const props = { workflow: { steps: workflow.steps }, readOnlyMode: 'plugin' };
  const render = select(handle(['steps', 'read']), props);
  const panel = byClass(render(), 'inspector'), details = renderToStaticMarkup(panel);
  expect(details).toMatch(/inspector-node">read<.*Read a page.*Inputs.*Outputs.*body/);
  expect(details).toMatch(/type-dot.*type-text.*body/);
  expect(details).not.toContain('Delete step');
  closeInspector(byClass(panel, 'inspector-head'));
  expect(byClass(render(), 'inspector')).toBeUndefined();
  for (const kind of ['inputs', 'outputs']) {
    const card = byClass(select(handle([kind]), props)(), 'inspector');
    expect(renderToStaticMarkup(card)).toContain('No ' + kind);
    expect(find(card, el => el.type === 'h4')).toBeUndefined();
  }
});

it.each(['inputs', 'outputs'])('identifies only renamed %s cards in plugin and history headers', kind => {
  const title = kind === 'inputs' ? 'Inputs' : 'Outputs';
  const flow = set(workflow, ['view', 'cards', kind, 0, 'title'], 'Settings');
  const record = { workflow: flow, inputs: { page: 'home' }, outputs: { answer: 'hello' } };
  for (const mode of [{ readOnlyMode: 'plugin' }, { record }]) {
    const header = id => byClass(select(id, { workflow: flow, ...mode })(), 'inspector-head');
    const [primary, renamed] = boundaryCards(flow, kind);
    expect(byClass(header(primary.nodeId), 'inspector-kind')).toBeUndefined();
    const details = header(renamed.nodeId);
    expect(find(details, el => el.type === 'h3').props.children).toBe('Settings');
    expect(renderToStaticMarkup(byClass(details, 'inspector-kind'))).toContain(title + ' card');
  }
});

it('omits blank plugin descriptions and jumps from linked inputs to their producer', () => {
  const flow = { steps: { ...workflow.steps, show: { use: 'display', in: { text: '=read.body' } } } };
  const render = select(handle(['steps', 'show']), { workflow: flow, readOnlyMode: 'plugin' });
  const panel = byClass(render(), 'inspector'), link = byClass(panel, 'ref-link');
  expect(renderToStaticMarkup(panel)).not.toMatch(/<p><\/p>|node-doc/);
  expect(renderToStaticMarkup(link)).toContain('=read.body');
  link.props.onClick();
  expect(byClass(render(), 'inspector').props['data-id']).toBe(handle(['steps', 'read']));
  expect(renderToStaticMarkup(byClass(render(), 'node-doc'))).toContain('Read a page');
});

it('disables the history inspector under run inputs and offers a repair beside the step error', () => {
  const onManageSecrets = vi.fn(), error = 'Secret "token" is not stored';
  const record = { workflow, steps: { read: { state: 'failed', error } } };
  const render = select(handle(['steps', 'read']), { record, onManageSecrets });
  expect(byClass(render({ runInputsOpen: true }), 'inspector').props.inert).toBe(true);
  const panel = byClass(render(), 'inspector'), problem = byClass(panel, 'problem');
  expect(panel.props.inert).toBeFalsy();
  expect(renderToStaticMarkup(problem)).toMatch(/is not stored.*Open Secrets/);
  const action = find(problem, el => el.type === DiagnosticAction);
  DiagnosticAction(action.props).props.onClick();
  expect(onManageSecrets).toHaveBeenCalledExactlyOnceWith('token');
  closeInspector(byClass(panel, 'inspector-head'));
  expect(byClass(render(), 'inspector')).toBeUndefined();
});

it.each(['failed', 'interrupted'])('jumps to the first %s call without moving calls out of order', state => {
  const onCall = vi.fn();
  const steps = {
    first: { node: 'format', state: 'done' },
    middle: { node: 'format', state },
    last: { node: 'format', state: 'failed' },
  };
  const record = { workflow, steps: { read: { state: 'failed', steps } } };
  const tree = byClass(select(handle(['steps', 'read']), { record, onCall })(), 'inspector');
  expect(renderToStaticMarkup(tree)).toMatch(/Jump to failed call.*Call first.*Call middle.*Call last/);
  button(tree, 'Jump to failed call').props.onClick();
  expect(onCall).toHaveBeenCalledExactlyOnceWith(['read', 'middle']);
});

it('puts recorded returns first, opening received values only for failures without output', () => {
  const onFrom = vi.fn(), onCall = vi.fn();
  const result = (state, outputs) => {
    const read = { state, workflow: {}, inputs: { url: 'home' }, outputs, steps: { fetch: { node: 'http.get', state: 'done' } } };
    return byClass(select(handle(['steps', 'read']), { record: { workflow, steps: { read } }, onFrom, onCall })(), 'inspector');
  };
  const tree = result('done', { body: 'hello' });
  const html = renderToStaticMarkup(tree);
  expect(html).toMatch(/inspector-head.*read.*step-result-meta.*done.*duration.*Run from here.*Returned.*hello.*Received.*home.*fetch · http.get/);
  expect(html).not.toContain('Call fetch');
  button(tree, 'Run from here').props.onClick();
  byClass(tree, 'call').props.onClick();
  expect(onFrom).toHaveBeenCalledWith('read');
  expect(onCall).toHaveBeenCalledWith(['read', 'fetch']);
  for (const [state, outputs, open] of [['done', undefined, false], ['failed', { body: false }, false], ['failed', {}, true], ['failed', undefined, true]]) {
    expect(byClass(result(state, outputs), 'step-result-received').props.open).toBe(open);
  }
});

it('shows live run answers, controls, nested calls and a last-step fallback in the editor', () => {
  const open = vi.fn(), stop = vi.fn(), trigger = vi.fn();
  const record = { workflow, state: 'done', inputs: { page: 'home' }, outputs: { answer: 'full result' },
    steps: { read: { state: 'done', outputs: { body: 'step result' }, steps: { child: { node: 'tool', state: 'done' } } } } };
  const stepRun = { step: '', id: 'live', record };
  const render = select(handle(['outputs']), { onEdit: vi.fn(), workflowName: 'site', onOpenRun: open, onStopLiveRun: stop,
    onTriggerFromRun: trigger, stepRun });
  const result = (run = stepRun) => byClass(render({ stepRun: run }), 'step-result');
  expect(renderToStaticMarkup(result())).toMatch(/Run outputs.*full result/);
  button(result(), 'Run without you…').props.onClick();
  expect(trigger).toHaveBeenCalledWith('site', record.inputs);
  expect(button(result({ ...stepRun, record: { ...record, unsaved: true } }), 'Run without you…')).toBeUndefined();
  button(result({ ...stepRun, record: { ...record, state: 'waiting' } }), 'Stop run').props.onClick();
  expect(stop).toHaveBeenCalledOnce();
  button(result(), 'Open full run').props.onClick();
  expect(open).toHaveBeenCalledWith('live');
  inspector(render()).props.data.choose({});
  const fallback = { ...record, workflow: { steps: workflow.steps }, outputs: {} };
  expect(renderToStaticMarkup(result({ ...stepRun, record: fallback }))).toContain('step result');
  drawing(render()).onNodeClick({ target: { closest: () => null } }, { id: handle(['steps', 'read']) });
  expect(renderToStaticMarkup(result())).toMatch(/Returned.*step result.*Call child.*tool/);
  byClass(result(), 'call').props.onClick();
  expect(open).toHaveBeenCalledWith('live', ['read', 'child']);
  const retry = vi.fn();
  const following = { ...stepRun, record: { ...record, state: 'running' }, followError: 'Stream disconnected' };
  const panel = byClass(render({ stepRun: following, openRunDisabled: true, onRetryFollow: retry }), 'step-result');
  expect(button(panel, 'Stop run')).toBeDefined();
  expect(button(panel, 'Open full run').props.disabled).toBe(true);
  expect(byClass(panel, 'call').props.disabled).toBe(true);
  button(panel, 'Retry').props.onClick();
  expect(retry).toHaveBeenCalledOnce();
  const staleStep = { ...record, state: 'stopped', steps: { read: { state: 'running' } } };
  expect(button(result({ ...stepRun, record: staleStep }), 'Stop run')).toBeUndefined();
});

it('shows a removed live result without failure, retry, stop or open actions', () => {
  const stepRun = { id: 'gone', removed: true, step: 'read', record: null };
  const render = select(handle(['steps', 'read']), { stepRun, onEdit: vi.fn(), onOpenRun: vi.fn(), onRetryFollow: vi.fn(), onStopLiveRun: vi.fn() });
  for (const extra of [{}, { error: 'Old error', followError: 'Old failure', record: { workflow, state: 'waiting' } }]) {
    const panel = byClass(render({ stepRun: { ...stepRun, ...extra } }), 'step-result');
    expect(byClass(panel, 'removed').props.children).toBe('removed');
    expect(byClass(panel, 'empty-outputs').props.children).toBe('This run was removed.');
    expect(renderToStaticMarkup(panel)).not.toMatch(/failed|problem|Retry|Stop run|Open full run|Running up to|Old error|Old failure/);
  }
});

it('labels a failed upstream step when the requested target never ran and respects an active field', () => {
  const flow = { steps: { ...workflow.steps, send: { use: 'send' } } };
  const render = select(handle(['steps', 'send']), { workflow: flow, onEdit: vi.fn() });
  const record = { workflow: flow, state: 'failed', steps: { read: { state: 'failed', error: 'Offline' } } };
  const stepRun = { id: 'partial', step: 'send', record };
  document.activeElement = { closest: selector => selector.includes('input') };
  render({ stepRun });
  render.runEffects(deps => deps?.[0] === stepRun.id);
  expect(inspector(render({ stepRun })).props.data.name).toBe('send');
  expect(renderToStaticMarkup(byClass(render({ stepRun }), 'step-result'))).toMatch(/Step Result · read.*Offline/);
  document.activeElement = null;
  const next = { ...stepRun, id: 'next' };
  render({ stepRun: next });
  render.runEffects(deps => deps?.[0] === next.id);
  expect(inspector(render({ stepRun: next })).props.data.name).toBe('read');
});

it('reveals a failed live step once unless the user already picked a card during that run', () => {
  const render = select(handle(['inputs']), { onEdit: vi.fn() });
  const follow = (id, state) => {
    const stepRun = { id, step: '', record: { workflow, state, steps: { read: { state } } } };
    render({ stepRun });
    render.runEffects(deps => deps?.[0] === id);
    return inspector(render({ stepRun })).props;
  };
  const failed = follow('first', 'failed');
  expect(failed.id).toBe(handle(['steps', 'read']));
  failed.data.choose({ ids: [handle(['outputs'])] });
  expect(follow('first', 'failed').id).toBe(handle(['outputs']));
  follow('second', 'running').data.choose({ ids: [handle(['inputs'])] });
  render({ stepRun: undefined });
  render.runEffects(deps => deps?.length === 2 && deps.every(value => value === undefined));
  expect(follow('second', 'failed').id).toBe(handle(['inputs']));
});

it('restores a manual live pick after a child Call remount and filters out deleted cards', () => {
  const livePickRef = { current: { runId: '', picked: false } }, editorSelectionRef = { current: [] };
  const flow = { steps: { ...workflow.steps, send: { use: 'send' } } };
  const props = { livePickRef, editorSelectionRef, workflow: flow, catalog, onEdit: vi.fn() };
  const stepRun = { id: 'live', record: { workflow: flow, state: 'running', steps: {} } };
  const id = handle(['steps', 'send']);
  const render = select(handle(['steps', 'read']), props);
  render({ stepRun });
  render.runEffects(deps => deps?.[0] === stepRun.id);
  inspector(render({ stepRun })).props.data.choose({ ids: [id] });
  render({ stepRun });
  render.runEffects(deps => Array.isArray(deps?.[2]));
  expect(editorSelectionRef.current).toEqual([id]);
  expect(livePickRef.current).toMatchObject({ runId: 'live', picked: true });

  const child = mount(Canvas({ ...props, record: { id: 'child', workflow: flow, steps: {} } }).props.children);
  expect(drawing(child()).nodes.some(node => node.selected)).toBe(false);
  child.runEffects(deps => Array.isArray(deps?.[2]));
  expect(editorSelectionRef.current).toEqual([id]);

  editorSelectionRef.current = [id, handle(['steps', 'removed'])];
  const failed = { ...stepRun, record: { workflow: flow, state: 'failed', steps: { read: { state: 'failed' } } } };
  const back = mount(Canvas({ ...props, stepRun: failed }).props.children);
  expect(inspector(back()).props.id).toBe(id);
  back.runEffects(deps => deps?.[0] === failed.id);
  expect(inspector(back()).props.id).toBe(id);
});

it('previews the upstream steps, consumed Inputs card and data edges on Run to here hover', async () => {
  const flow = { ...workflow, steps: { read: { use: 'read', in: { page: '=inputs.page' } }, send: { use: 'mail.send', in: { text: '=read.body' } } } };
  const render = select(handle(['steps', 'send']), { workflow: flow, onEdit: vi.fn(), onRunPart: vi.fn() });
  await check(render, { ...emptyReport, references: [
    { path: ['steps', 'read', 'in', 'page'], from: ['inputs', 'page'] },
    { path: ['steps', 'send', 'in', 'text'], from: ['read', 'body'] },
  ] });
  const head = byClass(mount(inspector(render()))(), 'inspector-head'), sub = byClass(head, 'inspector-sub');
  expect(renderToStaticMarkup(sub)).toContain('>mail.send</small>');
  const run = button(sub, 'Run to here');
  run.props.onMouseEnter();
  const preview = drawing(render());
  expect(preview.nodes.filter(node => node.data.inRunScope).map(node => node.id)).toEqual([
    boundaryCardNodeId('inputs', 'in2'), handle(['steps', 'read']), handle(['steps', 'send']),
  ]);
  expect(preview.edges.every(edge => edge.className.includes('in-run-scope'))).toBe(true);
  expect(renderToStaticMarkup(inspector(render()))).toContain('2 steps · 1 input');
  const header = byClass(mount(inspector(render()))(), 'inspector-head');
  expect(header.props.children.at(-1).props.className).toBe('run-scope-hint');
  run.props.onMouseLeave();
  expect(drawing(render()).nodes.some(node => node.data.inRunScope)).toBe(false);
});

it('splices a data edge only after both legs pass, by drop or slash on the selected wire', async () => {
  const edit = vi.fn(), path = ['outputs', 'wired'], id = handle(path);
  const render = select(handle(['outputs']), { onEdit: edit,
    catalog: [...catalog, { name: 'trim', inputs: { text: 'text' }, outputs: { result: 'text' } }] });
  await check(render, { ...emptyReport, references: [{ path, from: ['read', 'body'] }] });
  const incoming = { path: ['steps', 'trim', 'in', 'text'], from: ['read', 'body'] };
  const outgoing = { path, from: ['trim', 'result'] };
  const event = { clientX: 90, clientY: 50, preventDefault() {},
    dataTransfer: { types: ['application/x-inode-node'], getData: () => 'trim' },
    target: { closest: () => ({ getAttribute: key => key === 'data-testid' ? 'rf__edge-' + id : null }) } };
  byClass(render(), 'drawing').props.onDragOver(event);
  byClass(render(), 'drawing').props.onDragLeave({ currentTarget: { contains: () => true }, relatedTarget: {} });
  expect(drawing(render()).edges[0].className).toContain('splice-target');
  for (const good of [incoming, outgoing]) {
    call.mockImplementationOnce(async function* () { yield { ...emptyReport, references: [good] }; });
    const pending = byClass(render(), 'drawing').props.onDrop(event);
    expect(byClass(render(), 'notice')).toBeUndefined();
    expect(await pending).toBe(false);
    expect(edit).not.toHaveBeenCalled();
    expect(workflow.outputs.wired).toBe('=read.body');
    expect(byClass(render(), 'notice').props.children).toContain('Could not connect');
  }
  drawing(render()).onEdgeClick(null, { id });
  const listeners = {};
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  render();
  render.runEffects(deps => !deps);
  listeners.keydown({ ...noModifiers, key: '/', target: { closest: () => null }, preventDefault() {} });
  const popup = find(render(), el => el.props?.spliceEdgeId === id);
  call.mockImplementationOnce(async function* () { yield { ...emptyReport, references: [incoming, outgoing] }; });
  await popup.props.onChoose('trim');
  expect(edit).toHaveBeenCalledOnce();
  const next = edit.mock.calls[0][0](workflow);
  expect(next.steps.trim.in.text).toBe('=read.body');
  expect(next.outputs.wired).toBe('=trim.result');
  expect(inspector(render({ workflow: next })).props.data.name).toBe('trim');
});

it('rejects a stale wire drop and a rewired Quick Add target, and uses the drop hit over an old hover', async () => {
  const edit = vi.fn(), path = ['outputs', 'wired'], id = handle(path);
  const render = select(handle(['outputs']), { onEdit: edit,
    catalog: [...catalog, { name: 'trim', inputs: { text: 'text' }, outputs: { result: 'text' } }] });
  const report = from => ({ ...emptyReport, references: [{ path, from }] });
  await check(render, report(['read', 'body']));
  const event = { clientX: 90, clientY: 50, preventDefault() {},
    dataTransfer: { types: ['application/x-inode-node'], getData: () => 'trim' },
    target: { closest: () => ({ getAttribute: () => id }) } };
  const literal = { ...workflow, outputs: { wired: 'literal' } };
  await byClass(render({ workflow: literal }), 'drawing').props.onDrop(event);
  expect(byClass(render(), 'notice').props.children).toBe('Wait for checking to finish before splicing.');
  expect(edit).not.toHaveBeenCalled();
  drawing(render()).onEdgeClick(null, { id });
  const listeners = {};
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  render();
  render.runEffects(deps => !deps);
  listeners.keydown({ ...noModifiers, key: '/', target: { closest: () => null }, preventDefault() {} });
  const rewired = { ...workflow, outputs: { ...workflow.outputs, wired: '=inputs.page' } };
  const current = () => render({ workflow: rewired });
  expect(drawing(current()).edges).toHaveLength(0);
  call.mockImplementationOnce(async function* () { yield report(['inputs', 'page']); });
  render.runEffects(deps => deps?.[0] === 'check');
  await vi.waitFor(() => expect(drawing(current()).edges[0]?.sourceHandle).toBe(handle(['inputs', 'page'])));
  await find(current(), el => el.props?.spliceEdgeId === id).props.onChoose('trim');
  expect(byClass(current(), 'notice').props.children).toContain('connection changed');
  expect(edit).not.toHaveBeenCalled();
  byClass(current(), 'drawing').props.onDragOver(event);
  byClass(current(), 'drawing').props.onDrop({ ...event, target: { closest: () => null } });
  expect(edit.mock.calls[0][0](rewired).outputs.wired).toBe('=inputs.page');
  expect(call).toHaveBeenCalledTimes(2);
});

it('shows required validation and waits for compatibility before offering a fallback catalog', async () => {
  const path = ['steps', 'run', 'in', 'model'];
  const definition = { steps: { run: { use: 'agent' } } };
  call.mockImplementation(async function* () { throw new Error('offline'); });
  const field = mount(<Field path={path} workflowDefinition={definition} required port={{ kind: 'node', type: 'node' }}
    catalog={[{ name: 'fallback' }]} onChange={() => {}} />);
  const picker = () => find(field(), el => el.props?.fits);
  const first = picker();
  expect(call).toHaveBeenCalledWith('fits', definition, path, '');
  const render = mount(first);
  find(render(), el => el.props?.['aria-label'] === 'Node in box').props.onClick();
  const pending = render();
  expect(find(pending, el => el.props?.className === 'sr-required').props).toMatchObject({ required: true, value: '' });
  expect(renderToStaticMarkup(pending)).toContain('Checking fitting nodes…');
  expect(renderToStaticMarkup(pending)).not.toContain('fallback');
  await vi.waitFor(() => expect(picker().props.fits.state).toBe('error'));
  const html = renderToStaticMarkup(render(picker().props));
  expect(html).toMatch(/Could not check compatibility; showing all nodes.*fallback/);
});

it('cancels delayed proposals on read-only transitions or competing view edits and retains newer view-only moves', async () => {
  const before = { ...workflow, view: { title: 'before' } }, after = { ...workflow, view: { title: 'after' } };
  for (const mode of ['readOnly', 'view', 'wire']) {
    const edit = vi.fn();
    const render = mount({ type: props => useProposal(props.workflow, props.onEdit), props: { workflow: before, onEdit: edit } });
    const [, propose] = render();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    call.mockImplementation(async function* () { await pending; yield emptyReport; });
    const result = propose(() => ({ workflow: { ...before, doc: 'new', view: mode === 'wire' ? before.view : { title: 'proposal' } } }));
    render({ workflow: mode === 'readOnly' ? before : after, onEdit: mode === 'readOnly' ? undefined : edit });
    release();
    await result;
    if (mode === 'wire') expect(edit.mock.calls[0][0](after)).toEqual({ ...after, doc: 'new' });
    else expect(edit).not.toHaveBeenCalled();
  }
});

it('blocks list reorder and removal for drafts under this list, including nested inline workflow drafts', () => {
  const path = ['steps', 'a', 'in', 'tools'];
  const port = { type: 'list', kind: 'list', item: { type: 'node', kind: 'node' } };
  const render = drafts => renderToStaticMarkup(<Field path={path} value={['one', 'two']} port={port} drafts={drafts} onChange={() => {}} />);
  const child = [...path, '0', 'in', 'options'];
  for (const drafts of [
    { [handle(child)]: { path: child, error: 'Invalid JSON' } },
    { [handle([...path, '0']) + ':' + handle(['outputs', 'x'])]: { path: ['outputs', 'x'] } },
  ]) {
    const html = render(drafts);
    expect(html.match(/aria-label="Remove item" disabled="" title="Finish or clear active edits first"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Move item (up|down)" title="Finish or clear active edits first" disabled=""/g)).toHaveLength(4);
  }
  expect(render({ other: { path: ['steps', 'a', 'in', 'toolset'] } })).not.toContain('Finish or clear active edits first');
});

it('checks the run form list itself before shifting indices without a draft registry', () => {
  const port = { kind: 'list', type: 'list', item: { kind: 'object', type: 'object' } };
  const change = vi.fn(), reportValidity = vi.fn();
  const tree = mount(<Field port={port} value={[{}, {}]} onChange={change} />)();
  const querySelectorAll = vi.fn(() => [{ reportValidity }]);
  tree.props.ref.current = { querySelectorAll };
  const item = index => find(tree, el => el.type === Field && el.props.path.at(-1) === index);
  const move = (index, direction) => find(item(index), el => el.props?.['aria-label'] === 'Move item ' + direction).props.onClick();
  const remove = () => find(mount(item('1'))(), el => el.props?.['aria-label'] === 'Remove item').props.onClick();
  move('0', 'down'); move('1', 'up'); remove();
  expect(querySelectorAll).toHaveBeenCalledWith(':invalid, [data-draft="true"]');
  expect(reportValidity).toHaveBeenCalledTimes(3);
  expect(change).not.toHaveBeenCalled();
  querySelectorAll.mockReturnValue([]);
  move('0', 'down'); remove();
  expect(change).toHaveBeenCalledTimes(2);
});

it('restores a blank list item on blur while a sibling has an invalid draft', () => {
  const port = { kind: 'list', item: { kind: 'object' } };
  const value = [{}, { b: 2 }, { c: 3 }], change = vi.fn(), reportValidity = vi.fn();
  const tree = mount(<Field port={port} value={value} onChange={change} />)();
  const first = mount(find(tree, el => el.type === Field));
  button(first(), 'JSON').props.onClick();
  const entry = () => find(first(), el => el.type === 'textarea').props;
  const target = { value: '', setCustomValidity: vi.fn() };
  const erase = () => { entry().onChange({ target }); entry().onBlur({ target }); };
  tree.props.ref.current = { querySelectorAll: () => [target, { reportValidity }] };
  erase();
  expect(reportValidity).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  expect(entry().value).toBe('{}');
  tree.props.ref.current = { querySelectorAll: () => [target] };
  erase();
  expect(change.mock.calls[0][0](value)).toEqual(value.slice(1));
});

it('requires newly added and cleared outputs until a literal or wire is selected', () => {
  let current = workflow;
  const render = select(handle(['outputs']), { onEdit: update => { current = update(current); } });
  const ports = () => {
    const step = find(render({ workflow: current }), el => el.props?.inspector);
    return mount(find(mount(step)(), el => el.props?.fieldProps && el.props?.data))();
  };
  const picker = key => mount(find(ports(), el => el.props?.path?.[1] === key))();
  button(picker('wired'), 'Clear').props.onClick();
  expect(current.outputs.wired).toBe('');
  expect(renderToStaticMarkup(picker('wired'))).toContain('Connect step output');
  const validation = key => find(picker(key), el => el.props?.className === 'sr-required');
  expect(validation('wired').props).toMatchObject({ required: true, value: '', tabIndex: -1 });
  button(picker('wired'), 'Write value').props.onClick();
  expect(validation('wired')).toBeUndefined();
  expect(renderToStaticMarkup(picker('wired'))).toContain('&quot;&quot;');
  find(ports(), el => el.props?.className === 'add-port nodrag').props.onClick();
  const added = picker('value');
  expect(validation('value').props.required).toBe(true);
  expect(renderToStaticMarkup(added)).toContain('=read.body');
  find(added, el => el.type === 'select').props.onChange({ target: { value: '=read.body' } });
  expect(current.outputs.value).toBe('=read.body');
  expect(validation('value')).toBeUndefined();
  expect(renderToStaticMarkup(picker('value'))).toContain('Clear');
  button(picker('value'), 'Clear').props.onClick();
  expect(validation('value')).toBeDefined();
  current = { ...current, outputs: { ...current.outputs, value: '=read.body' } };
  expect(validation('value')).toBeUndefined();
});

it('remembers unwired outputs across remount and history changes, including closed inline workflows', () => {
  const inner = { steps: {}, outputs: { result: '' } };
  const literal = { ...inner, outputs: { ...inner.outputs } };
  const open = workflow => select(handle(['outputs']), { workflow, onEdit: vi.fn() });
  let render = open(literal);
  const data = (workflow = inner) => find(render({ workflow }), el => el.props?.inspector).props.data;
  data(literal).markUnwired('result', true);
  data(inner);
  expect(hasUnwiredOutputs(inner)).toBe(true);
  expect(hasUnwiredOutputs(literal)).toBe(false);
  const box = { use: inner };
  expect(hasUnwiredOutputs({ steps: { run: box } })).toBe(true);
  expect(hasUnwiredOutputs({ steps: { run: { use: 'wrap', in: { items: [{ fn: box }] } } } })).toBe(true);
  const outer = { inputs: { fn: { default: box } } };
  expect(hasUnwiredOutputs(outer)).toBe(true);
  render = open(inner);
  expect(data().unwiredOutputs.has('result')).toBe(true);
  const selected = drawing(render()), Card = selected.nodeTypes.step;
  const active = selected.nodes.find(node => node.data.kind === 'outputs');
  expect(active.data.active).toBe(true);
  expect(renderToStaticMarkup(<Card {...active} />)).not.toMatch(/value-preview|data-unwired/);
  data().choose({});
  const rf = drawing(render()), node = rf.nodes.find(node => node.data.kind === 'outputs');
  const html = renderToStaticMarkup(mount({ type: rf.nodeTypes.step, props: node })());
  expect(html).toContain('data-unwired');
  expect(html).not.toContain('value-preview');
  node.data.choose({ ids: [node.id] });
  data(literal);
  expect(data(literal).unwiredOutputs.size).toBe(0);
  data(inner);
  expect(data().unwiredOutputs.has('result')).toBe(true);
  data().markUnwired('result', false);
  render();
  expect(hasUnwiredOutputs(outer)).toBe(false);
});
