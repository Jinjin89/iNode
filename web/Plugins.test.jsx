import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mockState = { rows: [], search: [], reply: null, inspect: null, activeDraft: null, nodesCalls: 0 };

vi.mock('./Canvas', () => ({
  Dialog: ({ children }) => <div data-dialog="">{children}</div>,
  Field: ({ value }) => <span data-secret="">{value}</span>,
  useReply: (operation, _args, receive) => {
    if (operation === 'plugins' && mockState.rows.length) receive(mockState.rows);
    if (operation === 'search' && mockState.search.length) receive(mockState.search);
    if (operation === 'plugins inspect' && mockState.reply) receive(mockState.reply);
  },
}));
vi.mock('./client', () => ({
  op: { plugins: 'plugins', search: 'search', 'plugins inspect': 'plugins inspect', add: 'add', remove: 'remove', nodes: 'nodes', 'secret list': 'secret list', 'secret create': 'secret create', 'secret set': 'secret set' },
  call: (operation, ...args) => (async function* () {
    if (operation === 'secret list') yield mockState.list();
    if (operation === 'secret create' || operation === 'secret set') {
      yield null;
      mockState.store(operation, ...args);
    }
    if (operation === 'plugins') {
      if (mockState.reloadError) throw mockState.reloadError;
      yield mockState.rows;
    }
    if (operation === 'nodes') mockState.nodesCalls++;
    if (operation === 'plugins inspect' && mockState.inspect) yield mockState.inspect(...args);
    if (operation === 'add') yield 'installed';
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
    useCallback: fn => fn,
    useEffect: () => {},
  };
});

import { PluginDetails, PluginInspection, Plugins, inspectSourceWith, pluginChangeHandler } from './Plugins';
import { NewSecretDialog, Secrets } from './Secrets';

function renderPlugins(props) {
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

beforeEach(() => {
  mockState.rows = [];
  mockState.reloadError = null;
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

it('uses source labels supplied by the backend and reads naturally without adapters', () => {
  const render = sources => renderToStaticMarkup(<Plugins sources={sources} pending={[]} catalog={[]} changed={{}} />);
  expect(render([])).toContain('Enter a folder or a git URL to see what it will do before installing.');
  expect(render(['Example source', 'Another source'])).toContain('Enter a folder or a git URL, or another source (Example source, Another source) to see what it will do before installing.');
});

it('offers starter plugins before manual entry when nothing is installed', () => {
  mockState.search = [{ name: 'openai', source: 'starter:openai', origin: 'starter' }];
  const html = renderToStaticMarkup(renderPlugins({ sources: [], catalog: [], pending: [], changed: {} }));
  expect(html).toContain('Choose a plugin below');
  expect(html).toMatch(/Available plugins.*openai.*Starter.*>Add<.*Add a plugin/);
  expect(html).toContain('aria-label="Plugin source" placeholder="Folder path, git URL, or starter:openai"');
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
});

it('passes { source } on Add again so Inspection displays merged bound and unbound env rows', async () => {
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
  const tree = renderPlugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft, showSecrets: () => {} });
  const addAgain = findElement(tree, el => el.type === 'button' && el.props?.children === 'Add again');
  expect(addAgain).toBeTruthy();
  await addAgain.props.onClick();
  expect(setDraft).toHaveBeenCalledWith({ source: 'multi' });

  mockState.reply = inspected;
  mockState.activeDraft = { source: 'multi' };
  const html = renderToStaticMarkup(<Plugins sources={['OpenAPI']} catalog={[]} setCatalog={() => {}} perform={perform} pending={[]} ask={() => {}} fail={() => {}} log="" setLog={() => {}} changed={{}} setChanged={() => {}} draft={{ source: 'multi' }} setDraft={setDraft} showSecrets={() => {}} />);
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
  const tree = renderPlugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  const addBtn = findElement(tree, el => el.type === 'button' && el.props?.children === 'Add');
  expect(addBtn).toBeTruthy();
  await addBtn.props.onClick();
  expect(ask).toHaveBeenCalledTimes(1);
  const confirmHtml = renderToStaticMarkup(ask.mock.calls[0][1]);
  expect(confirmHtml).toContain('Setup: python3 -m pip install openai');

  mockState.reply = inspected;
  mockState.activeDraft = { source: 'starter:openai' };
  const html = renderToStaticMarkup(<Plugins sources={['OpenAPI']} catalog={[]} setCatalog={() => {}} perform={perform} pending={[]} ask={ask} fail={() => {}} log="" setLog={() => {}} changed={{}} setChanged={() => {}} draft={{ source: 'starter:openai' }} setDraft={() => {}} showSecrets={() => {}} />);
  expect(html).toContain('Available plugins');
  expect(html).toContain('Filter available plugins…');
  expect(html).toContain('Setup: python3 -m pip install openai');
});

it('routes catalog updates after plugin install through onCatalogChanged instead of calling op.nodes directly', async () => {
  mockState.search = [{ name: 'openai', doc: 'OpenAI starter nodes', source: 'starter:openai', origin: 'starter', installed: false }];
  const inspected = { name: 'openai', version: '2', source: 'starter:openai', doc: 'OpenAI', accesses: [] };
  mockState.inspect = () => inspected;
  const onCatalogChanged = vi.fn(async () => {});
  const ask = vi.fn();
  const perform = action => action();
  const tree = renderPlugins({ sources: [], catalog: [], onCatalogChanged, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  const addBtn = findElement(tree, el => el.type === 'button' && el.props?.children === 'Add');
  await addBtn.props.onClick();
  const confirmAction = ask.mock.calls[0][3];
  await confirmAction();
  expect(onCatalogChanged).toHaveBeenCalledWith(true);
  expect(mockState.nodesCalls).toBe(0);
});

it('refreshes plugin rows after removal without comparing an install confirmation', async () => {
  const onRows = vi.fn(), setChanged = vi.fn(), onCatalogChanged = vi.fn();
  const perform = vi.fn(action => action());
  const change = pluginChangeHandler({ perform, setChanged, onCatalogChanged, onRows });
  await change('remove', 'api');
  expect(perform).toHaveBeenCalledWith(expect.any(Function), 'plugin:api');
  expect(onRows).toHaveBeenCalledWith([]);
  expect(setChanged).not.toHaveBeenCalled();
  expect(onCatalogChanged).toHaveBeenCalledExactlyOnceWith(true);
});

it('retains the install log and refreshes the catalog even when reloading plugin rows fails', async () => {
  mockState.reloadError = new Error('Cannot reload plugins');
  let log = 'previous\n';
  const onCatalogChanged = vi.fn();
  const change = pluginChangeHandler({ perform: action => action(), setLog: update => { log = update(log); }, onCatalogChanged });
  await expect(change('add', 'api', { name: 'api' })).rejects.toThrow('Cannot reload plugins');
  expect(log).toBe('previous\ninstalled');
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
  const tree = renderPlugins({ sources: [], catalog: [], onCatalogChanged: () => {}, revision: 'rev-42', perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: mockState.activeDraft, setDraft: () => {}, showSecrets: () => {} });
  const inspection = findElement(tree, el => el.type === PluginInspection);
  expect(inspection).toBeTruthy();
  expect(inspection.props.revision).toBe('rev-42');
  const rendered = inspection.type(inspection.props);
  const secretField = findElement(rendered, el => el.props?.port?.kind === 'secret');
  expect(secretField).toBeTruthy();
  expect(secretField.props.revision).toBe('rev-42');
});

function secretDialog(existingNames) {
  const onCreated = vi.fn(), onClose = vi.fn();
  const render = () => {
    mockState.slot = 0;
    return NewSecretDialog({ existingNames, onCreated, onClose });
  };
  const form = () => findElement(render(), el => el.type === 'form').props;
  const input = label => findElement(render(), el => el.props?.['aria-label'] === label).props;
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
  input('Secret name').onChange({ target: { value: 'token' } });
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
  mockState.store.mockImplementationOnce(() => { throw new Error('secret "token" already exists'); });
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
  mockState.store.mockImplementationOnce(() => { throw new Error('already exists'); });
  const { input, submit } = secretDialog();
  await submit();
  input('Secret name').onChange({ target: { value: 'other' } });
  await submit();
  expect(mockState.store).toHaveBeenLastCalledWith('secret create', 'other', 'example');
});

it('keeps the newest plugin confirmation and ignores late confirmations, drafts and errors', async () => {
  const old = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const plugin = { name: 'new', source: 'new' };
  mockState.inspect = source => source === 'new' ? plugin : old[source].promise;
  const perform = vi.fn(action => action()), ask = vi.fn(), install = vi.fn(), setDraft = vi.fn(), setSourceError = vi.fn();
  const inspect = source => inspectSourceWith({ source, perform, ask, setDraft, setSourceError, install });
  const pending = old.map((_, i) => inspect(String(i)));
  await inspect('new');
  const keys = perform.mock.calls.map(([, key]) => key);
  expect(new Set(keys).size).toBe(4);
  expect(keys.every(key => key.startsWith('plugin inspect:'))).toBe(true);
  const html = renderToStaticMarkup(<Plugins sources={[]} pending={keys.slice(0, 1)} catalog={[]} changed={{}} />);
  expect(html).toMatch(/disabled=""[^>]*>Inspecting…/);
  old[0].resolve({ name: 'old', source: 'old' });
  old[1].resolve({ preparation: { editable: [{}], input: { source: 'old' } } });
  old[2].reject(new Error('stale inspection'));
  await Promise.all(pending);
  expect(setSourceError).not.toHaveBeenCalledWith('stale inspection');
  expect(setDraft).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
  ask.mock.calls[0][3]();
  expect(install).toHaveBeenCalledExactlyOnceWith('new', plugin);
});

function secretsScreen() {
  const ask = vi.fn();
  const render = () => {
    mockState.slot = 0;
    return Secrets({ ask, perform: action => action(), pending: [] });
  };
  const input = label => findElement(render(), el => el.props?.['aria-label'] === label).props;
  const submit = () => findElement(render(), el => el.type === 'form').props.onSubmit({ preventDefault() {} });
  input('Secret name').onChange({ target: { value: 'token' } });
  input('Secret value').onChange({ target: { value: 'example' } });
  return { ask, input, submit };
}

it('creates on the Secrets screen and asks before updating a known name', async () => {
  const { ask, input, submit } = secretsScreen();
  await submit();
  expect(mockState.store).toHaveBeenCalledExactlyOnceWith('secret create', 'token', 'example');
  expect(input('Secret value').value).toBe('');
  expect(ask).not.toHaveBeenCalled();
  input('Secret value').onChange({ target: { value: 'replacement' } });
  await submit();
  expect(mockState.store).toHaveBeenCalledOnce();
  expect(ask).toHaveBeenCalledExactlyOnceWith('Replace secret?', expect.stringContaining('“token”'), 'Replace secret', expect.any(Function));
  await ask.mock.calls[0][3]();
  expect(mockState.store).toHaveBeenLastCalledWith('secret set', 'token', 'replacement');
  expect(input('Secret value').value).toBe('');
});

it('refreshes the Secrets list on a concurrent creation and waits for explicit replacement', async () => {
  mockState.store.mockImplementationOnce(() => { throw new Error('secret "token" already exists'); });
  const { ask, input, submit } = secretsScreen();
  await submit();
  expect(mockState.store).toHaveBeenCalledExactlyOnceWith('secret create', 'token', 'example');
  expect(mockState.list).toHaveBeenCalledBefore(ask);
  expect(ask).toHaveBeenCalledExactlyOnceWith('Replace secret?', expect.stringContaining('“token”'), 'Replace secret', expect.any(Function));
  expect(input('Secret value').value).toBe('example');
  await ask.mock.calls[0][3]();
  expect(mockState.store).toHaveBeenLastCalledWith('secret set', 'token', 'example');
  expect(input('Secret value').value).toBe('');
});

it.each([false, true])('drops plugin inspection if another confirmation is open (editable %s)', async editable => {
  const reply = Promise.withResolvers();
  mockState.inspect = () => reply.promise;
  mockState.search = [{ name: 'api', source: 'api', origin: 'local' }];
  let blocked = false;
  const ask = vi.fn(), setDraft = vi.fn();
  const tree = renderPlugins({ sources: [], pending: [], catalog: [], ask, setDraft, perform: action => action(), canConfirm: () => !blocked });
  const pending = findElement(tree, el => el.props?.children === 'Add').props.onClick();
  blocked = true;
  reply.resolve({ name: 'api', source: 'api', preparation: editable ? { editable: [{}], input: { source: 'api' } } : undefined });
  await pending;
  expect(ask).not.toHaveBeenCalled();
  expect(setDraft).not.toHaveBeenCalled();
});
