import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mockState = { rows: [], search: [], reply: null, inspect: null, activeDraft: null, nodesCalls: 0 };

vi.mock('./Canvas', () => ({ Field: ({ value }) => <span data-secret="">{value}</span> }));
vi.mock('./ui', () => ({
  owner: () => mockState.dialog,
  useShortcuts: (keys, own) => { mockState.keys = keys; mockState.own = own; },
  Dialog: ({ children }) => <div data-dialog="">{children}</div>,
  useSecretNames: () => mockState.list(),
  addSecretName: name => mockState.list.mockReturnValue([name]),
  removeSecretName: () => mockState.list.mockReturnValue([]),
  useReply: (operation, _args, receive) => {
    if (operation === 'plugins') { mockState.receivePlugins = receive; if (mockState.rows.length) receive(mockState.rows); }
    if (operation === 'search' && mockState.search.length) receive(mockState.search);
    if (operation === 'plugins inspect' && mockState.reply) receive(mockState.reply);
  },
}));
vi.mock('./client', () => ({
  op: { plugins: 'plugins', search: 'search', 'plugins inspect': 'plugins inspect', add: 'add', remove: 'remove', nodes: 'nodes', 'secret list': 'secret list', 'secret create': 'secret create', 'secret set': 'secret set', 'secret remove': 'secret remove' },
  call: (operation, ...args) => (async function* () {
    if (operation === 'secret remove' || operation === 'remove') mockState.remove(operation, ...args);
    if (operation === 'secret create' || operation === 'secret set') {
      yield null;
      mockState.store(operation, ...args);
    }
    if (operation === 'plugins') mockState.pluginReads++;
    if (operation === 'nodes') mockState.nodesCalls++;
    if (operation === 'plugins inspect' && mockState.inspect) yield mockState.inspect(...args);
    if (operation === 'add') { mockState.add(...args); yield 'installed'; }
  })(),
}));
vi.mock('react', async () => {
  const actual = await vi.importActual('react');
  return {
    ...actual,
    useState: initial => {
      if (initial === null && mockState.reply) return [{ draft: mockState.activeDraft, plugin: mockState.reply }, () => {}];
      const index = mockState.slot++, slots = mockState.slots;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }];
    },
    useRef: initial => mockState.slots[mockState.slot++] ??= { current: initial },
    useCallback: (fn, deps) => {
      const index = mockState.slot++, prev = mockState.slots[index];
      if (!prev || deps.some((dep, i) => dep !== prev.deps[i])) mockState.slots[index] = { fn, deps };
      return mockState.slots[index].fn;
    },
    useEffect: fn => mockState.effects?.push(fn),
  };
});

import { PluginDetails, PluginInspection, Plugins, inspectSourceWith, pluginChangeHandler } from './Plugins';
import { NewSecretDialog, Secrets } from './Secrets';

function renderPlugins(props = {}) {
  props = { sources: [], catalog: [], pending: [], perform: action => action(), ...props };
  mockState.slot = 0;
  Plugins(props);
  mockState.slot = 0;
  return Plugins(props);
}

function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElement(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}

const button = (tree, label) => findElement(tree, el => el.type === 'button' && el.props.children === label)?.props;

beforeEach(() => {
  mockState.dialog = null;
  mockState.effects = null;
  mockState.add = vi.fn();
  mockState.remove = vi.fn();
  mockState.rows = [];
  mockState.pluginReads = 0;
  mockState.search = [];
  mockState.reply = null;
  mockState.inspect = null;
  mockState.activeDraft = null;
  mockState.slot = 0;
  mockState.slots = [];
  mockState.store = vi.fn();
  mockState.list = vi.fn(() => ['token']);
  mockState.nodesCalls = 0;
});

it('refreshes plugin status only on a new project revision or reconnect', () => {
  renderPlugins({ revision: 'v1' });
  const before = mockState.receivePlugins;
  renderPlugins({ revision: 'v1' });
  expect(mockState.receivePlugins).toBe(before);
  renderPlugins({ revision: 'v1:1' });
  expect(mockState.receivePlugins).not.toBe(before);
});

it('uses source labels supplied by the backend and reads naturally without adapters', () => {
  const render = sources => renderToStaticMarkup(<Plugins sources={sources} pending={[]} catalog={[]} />);
  expect(render([])).toContain('Add nodes from a folder or git URL.');
  expect(render(['Example source', 'Another source'])).toContain('Add nodes from a folder or git URL, or Example source, Another source.');
});

it('opens Available by default with no installed plugins and keeps manual entry in a dialog', () => {
  mockState.search = [{ name: 'openai', source: 'starter:openai', origin: 'starter' }];
  const html = renderToStaticMarkup(renderPlugins());
  expect(html).toContain('+ Add plugin');
  expect(html).toMatch(/<details [^>]*open="">.*Available.*openai.*Starter.*starter:openai.*>Add</);
  expect(html).not.toMatch(/<form|<table|Plugin source|>Installed</);
});

it('puts problems first, keeps installed permissions collapsed and confirms removal', async () => {
  mockState.rows = [
    { name: 'ok', state: 'running', source: 'local', version: '2', doc: 'Healthy', accesses: ['Read files'], process: ['python3', 'run.py'], env: { TOKEN: 'api_key' } },
    { name: 'broken', state: 'installed', error: 'Cannot load' },
    { name: 'boot', state: 'starting' },
    { name: 'gone', state: 'missing' },
    { name: 'down', state: 'unavailable' },
  ];
  const ask = vi.fn(), setLog = vi.fn();
  const tree = renderPlugins({ ask, setLog, log: 'Installation complete',
    catalog: [{ name: 'ok.echo' }, { name: 'okay.other' }] });
  const html = renderToStaticMarkup(tree);
  expect(html).toMatch(/Installed.*group-count">5<.*broken.*Cannot load.*gone.*down.*>ok<.*>boot</);
  expect(mockState.rows[0].name).toBe('ok');
  expect(html).toContain('class="state failed">missing');
  expect(html).toContain('class="state failed">unavailable');
  expect(html).toContain('class="state running">starting');
  expect(html).toContain('class="state done">running');
  expect(html).toMatch(/1 node<.*Healthy.*chip-list.*ok.echo/);
  expect(html).not.toContain('okay.other');
  expect(html).toMatch(/<details class="item-details"><summary>Accesses &amp; program<\/summary><small>Source: local.*Read files.*Program: python3 run.py.*TOKEN from secret api_key/);
  expect(html).toContain('Installation complete');
  button(tree, 'Dismiss').onClick({ preventDefault() {} });
  expect(setLog).toHaveBeenCalledWith('');
  button(tree, 'Remove').onClick();
  expect(mockState.remove).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledWith('Remove plugin?', expect.stringContaining('broken'), 'Remove plugin', expect.any(Function));
  await ask.mock.calls[0][3]();
  expect(mockState.remove).toHaveBeenCalledWith('remove', 'broken');
});

it('opens Available during search and clears the filter on Escape outside dialogs', () => {
  mockState.rows = [{ name: 'ok', state: 'installed' }];
  const group = () => findElement(renderPlugins(), el => el.props?.className?.includes('available-plugins'));
  const available = group();
  expect(available.props.open).toBe(false);
  const summary = findElement(available, el => el.type === 'summary');
  expect(summary).toBeTruthy();
  expect(findElement(summary, el => el.type === 'input')).toBeNull();
  const input = findElement(available, el => el.props?.['aria-label'] === 'Search available plugins');
  const details = { open: false };
  input.props.ref.current = {
    closest: selector => selector === 'details' ? details : null,
    focus: vi.fn(() => expect(details.open).toBe(true)),
  };
  mockState.keys.find();
  expect(input.props.ref.current.focus).toHaveBeenCalledOnce();
  input.props.onChange({ target: { value: ' ' } });
  expect(group().props.open).toBe(true);
  input.props.onChange({ target: { value: 'openai' } });
  expect(group().props.open).toBe(true);
  expect(mockState.own({ isComposing: true })).toBe(false);
  mockState.dialog = {};
  expect(mockState.own({})).toBe(false);
  mockState.dialog = null;
  mockState.keys.close();
  expect(group().props.open).toBe(false);
});

function sourceDialog() {
  const ask = vi.fn(), setDraft = vi.fn();
  const render = () => renderPlugins({ ask, setDraft });
  const dialog = () => findElement(render(), el => el.props?.label === 'Add plugin');
  const submit = () => findElement(dialog(), el => el.type === 'form').props.onSubmit({ preventDefault() {} });
  button(render(), '+ Add plugin').onClick();
  const input = findElement(dialog(), el => el.props?.['aria-label'] === 'Plugin source');
  expect(input.props).toMatchObject({ autoFocus: true, required: true, placeholder: 'Folder path, git URL, or starter:openai' });
  input.props.onChange({ target: { value: 'local' } });
  return { ask, setDraft, dialog, submit };
}

it('keeps source errors in the dialog and hands a successful retry to expanded confirmation', async () => {
  mockState.inspect = vi.fn().mockRejectedValueOnce(new Error('Bad source')).mockResolvedValue({ name: 'api', source: 'local', accesses: ['Send requests'] });
  const { ask, setDraft, dialog, submit } = sourceDialog();
  await submit();
  expect(renderToStaticMarkup(dialog())).toContain('role="alert">Bad source');
  expect(ask).not.toHaveBeenCalled();
  await submit();
  expect(mockState.inspect).toHaveBeenLastCalledWith('local');
  expect(dialog()).toBeNull();
  expect(setDraft).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
  const details = renderToStaticMarkup(ask.mock.calls[0][1]);
  expect(details).toContain('Send requests');
  expect(details).not.toContain('<details');
});

it('hands editable sources straight to inspection', async () => {
  const input = { source: 'local', kind: 'command' };
  mockState.inspect = () => ({ preparation: { input, editable: [{ name: 'env' }] } });
  const { ask, setDraft, dialog, submit } = sourceDialog();
  await submit();
  expect(dialog()).toBeNull();
  expect(setDraft).toHaveBeenCalledExactlyOnceWith(input);
  expect(ask).not.toHaveBeenCalled();
});

it('discards an inspection that returns after Cancel', async () => {
  const result = Promise.withResolvers();
  mockState.inspect = () => result.promise;
  const { ask, dialog, submit } = sourceDialog();
  const pending = submit();
  button(dialog(), 'Cancel').onClick();
  result.resolve({ name: 'api', source: 'local' });
  await pending;
  expect(dialog()).toBeNull();
  expect(ask).not.toHaveBeenCalled();
});

it('pins the prepared adapter input and refuses edits that have not been inspected yet', async () => {
  const draft = { source: 'wrapper', env: { TOKEN: 'key' } };
  const input = { ...draft, source: 'tool --serve', kind: 'command', name: 'wrapper' };
  mockState.activeDraft = draft;
  mockState.reply = { name: 'wrapper', revision: 'manifest:sha256:reviewed', preparation: { input } };
  const change = pluginChangeHandler({ perform: action => action(), setLog: vi.fn() });
  const submit = draft => {
    mockState.slot = 0;
    const tree = PluginInspection({ draft, pending: [], change, setDraft: vi.fn() });
    findElement(tree, el => el.type === 'form').props.onSubmit({ preventDefault() {} });
  };
  submit({ ...draft, env: {} });
  expect(mockState.add).not.toHaveBeenCalled();
  submit(draft);
  expect(mockState.add).toHaveBeenCalledExactlyOnceWith({ ...input, revision: mockState.reply.revision });
  expect(input).not.toHaveProperty('revision');
});

it('renders standalone plugin details and the editable inspection dialog', () => {
  mockState.activeDraft = { source: 'api', env: { TOKEN: 'key' } };
  mockState.reply = {
    name: 'api', version: '1', source: 'api', accesses: ['Calls API'],
    preparation: { editable: [{ name: 'env', kind: 'bindings', label: 'Environment' }] },
  };
  const details = renderToStaticMarkup(<PluginDetails plugin={mockState.reply} />);
  expect(details).toContain('Source: api');
  expect(details).toContain('Calls API');
  const dialog = renderToStaticMarkup(<PluginInspection draft={mockState.activeDraft} pending={[]} showSecrets={() => {}} />);
  expect(dialog).toContain('Install plugin?');
  expect(dialog).toContain('value="TOKEN"');
  expect(dialog).toContain('Manage secrets');
  expect(dialog).toContain('Calls API');
  expect(dialog).not.toContain('item-details');
});

it('passes { source } on Reinstall so Inspection displays merged bound and unbound env rows', async () => {
  const inspected = {
    name: 'multi',
    version: '1.0.0',
    source: 'multi',
    accesses: ['Calls API'],
    preparation: {
      input: { source: 'https://api.example/openapi.yaml', env: { ApiKey: 'k1' } },
      editable: [{ name: 'env', kind: 'bindings', label: 'Environment', value: { ApiKey: 'k1', AdminKey: '' } }],
    },
  };
  mockState.rows = [{ name: 'multi', version: '1.0.0', source: 'multi', state: 'running', accesses: ['Calls API'] }];
  mockState.inspect = () => inspected;
  const setDraft = vi.fn();
  const perform = action => action();
  const tree = renderPlugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, draft: null, setDraft, showSecrets: () => {} });
  await button(tree, 'Reinstall').onClick();
  expect(setDraft).toHaveBeenCalledWith({ source: 'multi' });

  mockState.reply = inspected;
  mockState.activeDraft = { source: 'multi' };
  const html = renderToStaticMarkup(<Plugins sources={['OpenAPI']} catalog={[]} setCatalog={() => {}} perform={perform} pending={[]} ask={() => {}} fail={() => {}} log="" setLog={() => {}} draft={{ source: 'multi' }} setDraft={setDraft} showSecrets={() => {}} />);
  expect(html).toContain('value="ApiKey"');
  expect(html).toContain('value="AdminKey"');
});

it('renders available plugins from op.search, inspects starter plugins on Add, and shows setup in Details', async () => {
  mockState.search = [
    { name: 'openai', doc: 'OpenAI starter nodes', source: 'starter:openai', origin: 'starter', installed: false },
    { name: 'helper', doc: 'Local helper', source: 'helper', origin: 'local', installed: true },
  ];
  const inspected = {
    name: 'openai',
    version: '1.0.0',
    source: 'starter:openai',
    doc: 'OpenAI starter nodes',
    accesses: ['Calls OpenAI'],
    setup: ['python3', '-m', 'pip', 'install', 'openai'],
  };
  mockState.inspect = () => inspected;
  const ask = vi.fn();
  const perform = action => action();
  const tree = renderPlugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  expect(renderToStaticMarkup(tree)).toMatch(/helper.*Local.*Local helper.*item-meta.*helper.*>Reinstall</);
  await button(tree, 'Add').onClick();
  expect(ask).toHaveBeenCalledTimes(1);
  const confirmHtml = renderToStaticMarkup(ask.mock.calls[0][1]);
  expect(confirmHtml).toContain('Setup: python3 -m pip install openai');

  mockState.reply = inspected;
  mockState.activeDraft = { source: 'starter:openai' };
  const html = renderToStaticMarkup(<Plugins sources={['OpenAPI']} catalog={[]} setCatalog={() => {}} perform={perform} pending={[]} ask={ask} fail={() => {}} log="" setLog={() => {}} draft={{ source: 'starter:openai' }} setDraft={() => {}} showSecrets={() => {}} />);
  expect(html).toContain('>Available<');
  expect(html).toContain('Filter available plugins…');
  expect(html).toContain('Setup: python3 -m pip install openai');
});

it('routes catalog updates after plugin install through onCatalogChanged instead of calling op.nodes directly', async () => {
  mockState.search = [{ name: 'openai', doc: 'OpenAI starter nodes', source: 'starter:openai', origin: 'starter', installed: false }];
  const inspected = { name: 'openai', revision: 'sha256:reviewed', version: '2', source: 'starter:openai', doc: 'OpenAI', accesses: [] };
  mockState.inspect = () => inspected;
  const onCatalogChanged = vi.fn(async () => {});
  const ask = vi.fn();
  const perform = action => action();
  const tree = renderPlugins({ sources: [], catalog: [], onCatalogChanged, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  await button(tree, 'Add').onClick();
  const confirmAction = ask.mock.calls[0][3];
  await confirmAction();
  expect(mockState.add).toHaveBeenCalledExactlyOnceWith({ source: 'starter:openai', kind: 'plugin', revision: inspected.revision });
  expect(onCatalogChanged).toHaveBeenCalledWith(true);
  expect(mockState.nodesCalls).toBe(0);
});

it('leaves plugin rows to the revision-driven reader after removal', async () => {
  const onCatalogChanged = vi.fn();
  const perform = vi.fn(action => action());
  const change = pluginChangeHandler({ perform, onCatalogChanged });
  await change('remove', 'api');
  expect(perform).toHaveBeenCalledWith(expect.any(Function), 'plugin:api');
  expect(mockState.pluginReads).toBe(0);
  expect(onCatalogChanged).toHaveBeenCalledExactlyOnceWith(true);
});

it('streams the install log and refreshes the catalog without a competing list read', async () => {
  let log = 'previous\n';
  const onCatalogChanged = vi.fn();
  const change = pluginChangeHandler({ perform: action => action(), setLog: update => { log = update(log); }, onCatalogChanged });
  await change('add', 'api', { name: 'api' });
  expect(log).toBe('previous\ninstalled');
  expect(mockState.pluginReads).toBe(0);
  expect(onCatalogChanged).toHaveBeenCalledExactlyOnceWith(true);
});

it('threads revision into Inspection secret Field so CLI secret additions refresh live (#J)', () => {
  mockState.reply = {
    name: 'openai',
    version: '1',
    source: 'starter:openai',
    accesses: [],
    preparation: {
      input: { source: 'starter:openai', env: { API_KEY: '' } },
      editable: [{ name: 'env', label: 'Environment', kind: 'bindings' }],
    },
  };
  mockState.activeDraft = { source: 'starter:openai', env: { API_KEY: '' } };
  const tree = renderPlugins({ sources: [], catalog: [], onCatalogChanged: () => {}, revision: 'rev-42', perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, draft: mockState.activeDraft, setDraft: () => {}, showSecrets: () => {} });
  const inspection = findElement(tree, el => el.type === PluginInspection);
  expect(inspection).toBeTruthy();
  expect(inspection.props.revision).toBe('rev-42');
  const rendered = inspection.type(inspection.props);
  const secretField = findElement(rendered, el => el.props?.port?.kind === 'secret');
  expect(secretField).toBeTruthy();
  expect(secretField.props.revision).toBe('rev-42');
});

function secretDialog(existingNames, initialName = '') {
  const onCreated = vi.fn(), onClose = vi.fn();
  const render = () => {
    mockState.slot = 0;
    return NewSecretDialog({ existingNames, initialName, onCreated, onClose });
  };
  const form = () => findElement(render(), el => el.type === 'form').props;
  const input = label => findElement(render(), el => el.props?.['aria-label'] === label).props;
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
  if (!initialName) input('Secret name').onChange({ target: { value: 'token' } });
  input('Secret value').onChange({ target: { value: 'example' } });
  return { render, input, submit: () => form().onSubmit(event), event, onCreated, onClose };
}

it('stores a secret in place, clears the password and returns only the name', async () => {
  const { render, input, submit, event, onCreated, onClose } = secretDialog();
  expect(render().props.label).toBe('Store a secret');
  expect(input('Secret name')).toMatchObject({ autoFocus: true, required: true });
  expect(input('Secret value')).toMatchObject({ type: 'password', autoComplete: 'new-password' });
  expect(renderToStaticMarkup(render())).toContain('Store secret');
  await submit();
  expect(event.stopPropagation).toHaveBeenCalled();
  expect(mockState.store).toHaveBeenCalledWith('secret create', 'token', 'example');
  expect(input('Secret value').value).toBe('');
  expect(onCreated).toHaveBeenCalledWith('token');
  expect(onClose).toHaveBeenCalledOnce();
});

it('confirms a replacement in the same dialog before storing', async () => {
  const { render, input, submit, onCreated, onClose } = secretDialog(['token', 'other']);
  await submit();
  expect(mockState.store).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  const html = renderToStaticMarkup(render());
  expect(html).toContain('A secret named “token” already exists. Submit again to replace its stored value.');
  expect(html).toContain('Replace secret');
  input('Secret name').onChange({ target: { value: 'other' } });
  await submit();
  expect(mockState.store).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(render())).toContain('A secret named “other” already exists.');
  await submit();
  expect(mockState.store).toHaveBeenCalledExactlyOnceWith('secret set', 'other', 'example');
  expect(onCreated).toHaveBeenCalledWith('other');
});

it('keeps the dialog open after a failed write and allows retry', async () => {
  mockState.store.mockImplementationOnce(() => { throw new Error('Cannot store secret'); });
  const { render, submit, onCreated, onClose } = secretDialog();
  await submit();
  expect(renderToStaticMarkup(render())).toContain('role="alert">Cannot store secret');
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await submit();
  expect(onCreated).toHaveBeenCalledWith('token');
});

it('requires confirmation when another client creates the same secret after the list loaded', async () => {
  mockState.store.mockImplementationOnce(() => { throw Object.assign(new Error('Name taken'), { kind: 'exists' }); });
  const { render, submit, onCreated, onClose } = secretDialog();
  await submit();
  expect(mockState.store).toHaveBeenCalledExactlyOnceWith('secret create', 'token', 'example');
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(render())).toContain('A secret named “token” already exists. Submit again to replace its stored value.');
  await submit();
  expect(mockState.store).toHaveBeenLastCalledWith('secret set', 'token', 'example');
  expect(onCreated).toHaveBeenCalledWith('token');
  expect(onClose).toHaveBeenCalledOnce();
});

it('discards a conflict confirmation if the secret name changes', async () => {
  mockState.store.mockImplementationOnce(() => { throw Object.assign(new Error('Name taken'), { kind: 'exists' }); });
  const { input, submit } = secretDialog();
  await submit();
  input('Secret name').onChange({ target: { value: 'other' } });
  await submit();
  expect(mockState.store).toHaveBeenLastCalledWith('secret create', 'other', 'example');
});

it('prefills only the name, focuses the password and still requires a second submit to replace', async () => {
  const { input, submit, onCreated } = secretDialog(['api'], 'api');
  expect(input('Secret name')).toMatchObject({ autoFocus: false, value: 'api' });
  expect(input('Secret value')).toMatchObject({ autoFocus: true, type: 'password' });
  await submit();
  expect(mockState.store).not.toHaveBeenCalled();
  await submit();
  expect(mockState.store).toHaveBeenCalledExactlyOnceWith('secret set', 'api', 'example');
  expect(onCreated).toHaveBeenCalledWith('api');
});

function secretsScreen() {
  const ask = vi.fn(), perform = vi.fn(action => action());
  const render = (props = {}) => {
    mockState.slot = 0;
    mockState.effects = [];
    const tree = Secrets({ ask, perform, pending: [], ...props });
    mockState.effects.forEach(fn => fn());
    mockState.effects = null;
    return tree;
  };
  const dialog = props => findElement(render(props), el => el.type === NewSecretDialog)?.props;
  render();
  return { ask, perform, render, dialog };
}

it('offers the same dialog from both empty-state actions and refreshes the list on creation', async () => {
  mockState.list.mockReturnValue([]);
  const { render, dialog } = secretsScreen();
  const html = renderToStaticMarkup(render());
  expect(html).toContain('empty-state');
  expect(html).not.toMatch(/<form|<table/);
  button(render(), 'Store a secret').onClick();
  expect(dialog()).toMatchObject({ initialName: '', existingNames: [] });
  dialog().onClose();
  expect(dialog()).toBeUndefined();
  button(render(), '+ Store secret').onClick();
  const opened = dialog(), slots = mockState.slots;
  mockState.slots = [];
  await secretDialog(opened.existingNames).submit();
  mockState.slots = slots;
  opened.onClose();
  const stored = renderToStaticMarkup(render());
  expect(stored).toContain('<section class="list-group"><div class="group-heading"><span>Stored secrets</span><span class="group-count">1</span></div><ul class="list-card item-list">');
  expect(stored).toMatch(/token.*Replace….*Remove/);
});

it('prefills a replacement by name and opens missing-secret presets only once per ID', () => {
  const { render, dialog } = secretsScreen();
  button(render(), 'Replace…').onClick();
  expect(dialog()).toMatchObject({ initialName: 'token', existingNames: ['token'] });
  dialog().onClose();
  const preset = { presetName: 'other', presetId: 1 };
  render(preset);
  const opened = dialog(preset);
  expect(opened.initialName).toBe('other');
  opened.onClose();
  expect(dialog(preset)).toBeUndefined();
  render({ ...preset, presetId: 2 });
  expect(dialog().initialName).toBe('other');
});

it('confirms secret removal by name, disables busy actions and reloads names', async () => {
  const { render, ask, perform } = secretsScreen();
  button(render(), 'Remove').onClick();
  expect(ask).toHaveBeenCalledWith('Remove secret?', expect.stringContaining('“token”'), 'Remove secret', expect.any(Function));
  expect(mockState.remove).not.toHaveBeenCalled();
  const busy = render({ pending: ['secret:token'] });
  expect(button(busy, 'Working…').disabled).toBe(true);
  expect(button(busy, 'Replace…').disabled).toBe(true);
  await ask.mock.calls[0][3]();
  expect(perform).toHaveBeenCalledWith(expect.any(Function), 'secret:token');
  expect(mockState.remove).toHaveBeenCalledExactlyOnceWith('secret remove', 'token');
  render();
  expect(renderToStaticMarkup(render())).toContain('empty-state');
});

it('keeps the newest plugin confirmation and ignores late confirmations, drafts and errors', async () => {
  const old = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const plugin = { name: 'new', source: 'new', revision: 'git:reviewed' };
  mockState.inspect = source => source === 'new' ? plugin : old[source].promise;
  const perform = vi.fn(action => action()), ask = vi.fn(), install = vi.fn(), setDraft = vi.fn(), setSourceError = vi.fn();
  const inspect = source => inspectSourceWith({ source, perform, ask, setDraft, setSourceError, install });
  const pending = old.map((_, i) => inspect(String(i)));
  await inspect('new');
  const keys = perform.mock.calls.map(([, key]) => key);
  expect(new Set(keys).size).toBe(4);
  expect(keys.every(key => key.startsWith('plugin inspect:'))).toBe(true);
  const html = renderToStaticMarkup(<Plugins sources={[]} pending={keys.slice(0, 1)} catalog={[]} />);
  expect(html).toMatch(/disabled=""[^>]*>\+ Add plugin/);
  old[0].resolve({ name: 'old', source: 'old' });
  old[1].resolve({ preparation: { editable: [{}], input: { source: 'old' } } });
  old[2].reject(new Error('stale inspection'));
  await Promise.all(pending);
  expect(setSourceError).not.toHaveBeenCalledWith('stale inspection');
  expect(setDraft).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
  ask.mock.calls[0][3]();
  expect(install).toHaveBeenCalledExactlyOnceWith({ source: 'new', kind: 'plugin', revision: plugin.revision }, plugin);
});

it.each([false, true])('drops plugin inspection if another confirmation is open (editable %s)', async editable => {
  const reply = Promise.withResolvers();
  mockState.inspect = () => reply.promise;
  mockState.search = [{ name: 'api', source: 'api', origin: 'local' }];
  let blocked = false;
  const ask = vi.fn(), setDraft = vi.fn();
  const tree = renderPlugins({ sources: [], pending: [], catalog: [], ask, setDraft, perform: action => action(), canConfirm: () => !blocked });
  const pending = button(tree, 'Add').onClick();
  blocked = true;
  reply.resolve({ name: 'api', source: 'api', preparation: editable ? { editable: [{}], input: { source: 'api' } } : undefined });
  await pending;
  expect(ask).not.toHaveBeenCalled();
  expect(setDraft).not.toHaveBeenCalled();
});
