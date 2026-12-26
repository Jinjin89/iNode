import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const fixture = [
  { id: 'r1', node: 'welcome', step: 'join', state: 'done', created: '2026-01-01T00:00:00Z', inputs: {}, outputs: {} },
  { id: 'r2', node: 'welcome', state: 'done', trigger: 'daily', created: '2026-01-01T00:01:00Z', inputs: {}, outputs: {} },
];

vi.mock('./Canvas', () => ({
  useReply: (_op, _args, receive) => { receive(fixture); },
}));
vi.mock('./client', () => ({ op: { runs: 'runs' } }));
vi.mock('react', async () => {
  const actual = await vi.importActual('react');
  return { ...actual, useState: initial => [Array.isArray(initial) ? fixture : initial, () => {}] };
});

import { Runs } from './Runs';

it('displays node and step for partial runs while keeping the workflow filter on node names only', () => {
  const html = renderToStaticMarkup(<Runs showRun={() => {}} fail={() => {}} />);
  expect(html).toContain('welcome · join');
  const select = html.match(/<select[^>]*aria-label="Filter by workflow"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '';
  expect(select).toContain('<option>welcome</option>');
  expect(select).not.toContain('·');
});

it('filters runs from parent state and reports each change with the other filters preserved', () => {
  const filters = { node: 'welcome', state: 'done', trigger: '' };
  const onFiltersChange = vi.fn();
  const tree = Runs({ filters, onFiltersChange });
  expect(renderToStaticMarkup(tree)).toContain('welcome · join');
  const selects = {};
  function collect(children) {
    React.Children.forEach(children, child => {
      if (child?.type === 'select') selects[child.props['aria-label']] = child.props;
      else if (child?.props) collect(child.props.children);
    });
  }
  collect(tree);
  for (const [label, key, value] of [['workflow', 'node', ''], ['state', 'state', ''], ['trigger', 'trigger', 'daily']]) {
    const select = selects['Filter by ' + label];
    expect(select.value).toBe(filters[key]);
    select.onChange({ target: { value } });
    expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, [key]: value });
  }
  const filtered = renderToStaticMarkup(<Runs filters={onFiltersChange.mock.lastCall[0]} onFiltersChange={onFiltersChange} />);
  expect(filtered).not.toContain('welcome · join');
  expect(filtered).toContain('>r2<');
});
