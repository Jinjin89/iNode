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
  op: { plugins: 'plugins', search: 'search', 'plugins inspect': 'plugins inspect', add: 'add', remove: 'remove', nodes: 'nodes' },
  call: (operation, ...args) => (async function* () {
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
      if (Array.isArray(initial) && mockState.rows.length && mockState.pickSearch) return [mockState.search, () => {}];
      if (Array.isArray(initial) && mockState.rows.length) return [mockState.rows, () => {}];
      if (initial && typeof initial === 'object' && mockState.activeDraft) return [mockState.activeDraft, () => {}];
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useCallback: fn => fn,
    useEffect: () => {},
  };
});

import { Plugins } from './Plugins';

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
  mockState.search = [];
  mockState.reply = null;
  mockState.inspect = null;
  mockState.activeDraft = null;
  mockState.pickSearch = false;
  mockState.nodesCalls = 0;
});

it('uses source labels supplied by the backend and reads naturally without adapters', () => {
  const render = sources => renderToStaticMarkup(<Plugins sources={sources} pending={[]} catalog={[]} changed={{}} />);
  expect(render([])).toContain('Enter a folder or a git URL to see what it will do before installing.');
  expect(render(['Example source', 'Another source'])).toContain('Enter a folder or a git URL, or another source (Example source, Another source) to see what it will do before installing.');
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
  const tree = Plugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft, showSecrets: () => {} });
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
  // Walk Plugins with state mock returning search entries for available list.
  const reactMod = await import('react');
  const origUseState = reactMod.useState;
  const spy = vi.spyOn(reactMod, 'useState').mockImplementation(initial => {
    if (Array.isArray(initial)) return [mockState.search, () => {}];
    return origUseState(initial);
  });
  const tree = Plugins({ sources: ['OpenAPI'], catalog: [], setCatalog: () => {}, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  spy.mockRestore();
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
  const reactMod = await import('react');
  const origUseState = reactMod.useState;
  const spy = vi.spyOn(reactMod, 'useState').mockImplementation(initial => {
    if (Array.isArray(initial)) return [mockState.search, () => {}];
    return origUseState(initial);
  });
  const tree = Plugins({ sources: [], catalog: [], onCatalogChanged, perform, pending: [], ask, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: null, setDraft: () => {}, showSecrets: () => {} });
  spy.mockRestore();
  const addBtn = findElement(tree, el => el.type === 'button' && el.props?.children === 'Add');
  await addBtn.props.onClick();
  const confirmAction = ask.mock.calls[0][3];
  await confirmAction();
  expect(onCatalogChanged).toHaveBeenCalledWith(true);
  expect(mockState.nodesCalls).toBe(0);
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
  const tree = Plugins({ sources: [], catalog: [], onCatalogChanged: () => {}, revision: 'rev-42', perform: fn => fn(), pending: [], ask: () => {}, fail: () => {}, log: '', setLog: () => {}, changed: {}, setChanged: () => {}, draft: mockState.activeDraft, setDraft: () => {}, showSecrets: () => {} });
  const inspection = findElement(tree, el => typeof el.type === 'function' && el.type.name === 'Inspection');
  expect(inspection).toBeTruthy();
  expect(inspection.props.revision).toBe('rev-42');
  const rendered = inspection.type(inspection.props);
  const secretField = findElement(rendered, el => el.props?.port?.kind === 'secret');
  expect(secretField).toBeTruthy();
  expect(secretField.props.revision).toBe('rev-42');
});
