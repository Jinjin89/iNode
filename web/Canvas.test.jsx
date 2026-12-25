import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ReactFlow } from '@xyflow/react';
import { Canvas, Dialog, Field, NodeList, hasUnwiredOutputs, useProposal } from './Canvas';
import { NewSecretDialog } from './Secrets';
import { call } from './client';
import { boundaryCardNodeId, emptyReport, handle } from './model';

vi.mock('./client', () => ({ op: { fits: 'fits' }, call: vi.fn() }));
vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal(), useUpdateNodeInternals: () => () => {}, useReactFlow: () => ({}), useKeyPress: () => false,
  useStore: read => read({ width: 1000, height: 700, nodeLookup: [], transform: [0, 0, 1] }),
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
    useState: value => active ? slot(() => value) : react.useState(value),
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
      if (deps?.[0] === 'fits' && !active.started) { active.start = effect; active.started = true; }
    },
  };
});

function mount({ type, props }) {
  const state = { slots: [] };
  return (updates = {}) => {
    state.index = 0;
    state.layout = [];
    active = state;
    try {
      const tree = type({ ...props, ...updates });
      for (const effect of state.layout) effect();
      state.start?.();
      state.start = null;
      return tree;
    } finally { active = undefined; }
  };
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
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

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
  tree.props.ref.current = { querySelector: () => null, closest: () => null };
  const flow = find(tree, el => el.type === ReactFlow);
  flow.props.onNodeClick({ target: { closest: () => null } }, { id });
  return render;
}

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
    expect(html).toContain('Merge into ' + title);
    expect(html).toContain(input ? 'aria-label="Input type"' : 'aria-label="JSON value"');
    expect(html).toContain(input ? 'Custom…' : '&quot;&quot;');
    inspector.props.data.toggle();
    expect(find(render(), el => el.props?.inspector).props.data.open).toBe(true);
    expect(inspector.props.data.remove()).toBe(false);
    expect(inspector.props.data.edit).not.toHaveBeenCalled();
  }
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
  const editor = select(id, { onEdit: vi.fn(), onRunPart: vi.fn(), stepRun: { step: 'read', record } })();
  expect(renderToStaticMarkup(find(editor, el => el.props?.inspector))).toMatch(/Run to here.*Give this back.*Received.*Returned.*hello/);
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
