import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ReactFlow } from '@xyflow/react';
import { Canvas, DiagnosticAction, Dialog, Field, NodeList, hasUnwiredOutputs, useProposal } from './Canvas';
import { NewSecretDialog } from './Secrets';
import { call } from './client';
import { boundaryCardNodeId, boundaryCards, emptyReport, handle } from './model';

const getInternalNode = vi.hoisted(() => vi.fn());
const nodeLookup = vi.hoisted(() => new Map());
vi.mock('./client', () => ({ op: { fits: 'fits', check: 'check' }, call: vi.fn() }));
vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal(), useUpdateNodeInternals: () => () => {}, useReactFlow: () => ({ getInternalNode, screenToFlowPosition: point => point }), useKeyPress: () => false,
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
    useMemo: (fn, deps) => active ? slot(fn)[0] : react.useMemo(fn, deps),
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
  render.runEffects = match => {
    for (const { effect, deps } of state.effects) if (match(deps)) effect();
  };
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
afterEach(() => { nodeLookup.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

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
    const render = mount(<Field port={secret} onChange={change} references={references} onManageSecrets={() => {}} />);
    const field = render();
    expect(renderToStaticMarkup(field)).toContain('Manage secrets');
    button(field, '+ New secret…').props.onClick();
    const dialog = find(render(), element => element.type === NewSecretDialog);
    expect(dialog.props.existingNames).toEqual([]);
    dialog.props.onCreated('=key');
    dialog.props.onClose();
    expect(change).toHaveBeenCalledWith(references ? '==key' : '=key');
    expect(renderToStaticMarkup(render())).toContain('<option>=key</option>');
  }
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
  await vi.waitFor(() => expect(inspector(render()).props.data.fresh).toBe(true));
}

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
    expect(html).toContain('aria-label="Card group"');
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
  const header = mount(inspector(render({ workflow: empty })))();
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
  const expanded = { width: 310, height: 640 };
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

it('keeps step results in a single editor and filters recorded values to the selected input card', () => {
  const id = handle(['steps', 'read']), values = { page: 'home', key: 'private' };
  const record = { workflow, inputs: values, steps: { read: { state: 'done', inputs: {}, outputs: { body: 'hello' } } } };
  const editor = select(id, { workflow: { ...workflow, outputs: {} }, onEdit: vi.fn(), onRunPart: vi.fn(), stepRun: { step: 'read', record } })();
  const result = renderToStaticMarkup(find(editor, el => el.props?.inspector));
  expect(result).toMatch(/Run to here.*Returned.*hello.*Received.*Give this back/);
  expect(result).toMatch(/<h3 tabindex="-1">Step Result.*value-summary.*value-scalar.*hello.*<details class="step-result-received"><summary>Received<\/summary>.*<h4>Inputs/);
  expect(find(editor, el => el.props?.className === 'inspector step-result')).toBeUndefined();
  const run = select(boundaryCardNodeId('inputs', 'in2'), { record })();
  const html = renderToStaticMarkup(find(run, el => el.type === 'aside'));
  expect(html).toMatch(/Settings.*home/);
  expect(html).not.toContain('private');
  const plugin = select(id, { readOnlyMode: 'plugin' })();
  const details = renderToStaticMarkup(find(plugin, el => el.type === 'aside'));
  expect(details).toMatch(/Read a page.*Outputs.*body/);
  expect(details).not.toContain('Delete step');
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
  const flow = { ...workflow, steps: { read: { use: 'read', in: { page: '=inputs.page' } }, send: { use: 'send', in: { text: '=read.body' } } } };
  const render = select(handle(['steps', 'send']), { workflow: flow, onEdit: vi.fn(), onRunPart: vi.fn() });
  await check(render, { ...emptyReport, references: [
    { path: ['steps', 'read', 'in', 'page'], from: ['inputs', 'page'] },
    { path: ['steps', 'send', 'in', 'text'], from: ['read', 'body'] },
  ] });
  const run = button(mount(inspector(render()))(), 'Run to here');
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
  const popup = () => find(render(), el => el.props?.spliceEdgeId === id);
  call.mockImplementationOnce(async function* () { yield report(['inputs', 'page']); });
  render.runEffects(deps => deps?.[0] === 'check');
  await vi.waitFor(() => expect(drawing(render()).edges[0].sourceHandle).toBe(handle(['inputs', 'page'])));
  await popup().props.onChoose('trim');
  expect(byClass(render(), 'notice').props.children).toContain('connection changed');
  expect(edit).not.toHaveBeenCalled();
  byClass(render(), 'drawing').props.onDragOver(event);
  byClass(render(), 'drawing').props.onDrop({ ...event, target: { closest: () => null } });
  expect(edit.mock.calls[0][0](workflow).outputs.wired).toBe('=read.body');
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
  data(literal);
  expect(data(literal).unwiredOutputs.size).toBe(0);
  data(inner);
  expect(data().unwiredOutputs.has('result')).toBe(true);
  data().markUnwired('result', false);
  render();
  expect(hasUnwiredOutputs(outer)).toBe(false);
});
