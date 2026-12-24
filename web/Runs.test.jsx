import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const fixture = [
  { id: 'r1', node: 'welcome', step: 'join', state: 'done', created: '2026-01-01T00:00:00Z', inputs: {}, outputs: {} },
  { id: 'r2', node: 'welcome', state: 'done', created: '2026-01-01T00:01:00Z', inputs: {}, outputs: {} },
];

vi.mock('./Canvas', () => ({
  useReply: (_op, _args, receive) => { receive(fixture); },
}));
vi.mock('./client', () => ({ op: { runs: 'runs' } }));
vi.mock('react', async () => {
  const actual = await vi.importActual('react');
  return { ...actual, useState: initial => [initial === undefined ? undefined : Array.isArray(initial) ? fixture : initial, () => {}] };
});

import { Runs } from './Runs';

it('displays node and step for partial runs while keeping the workflow filter on node names only', () => {
  const html = renderToStaticMarkup(<Runs showRun={() => {}} fail={() => {}} />);
  expect(html).toContain('welcome · join');
  const select = html.match(/<select[^>]*aria-label="Filter by workflow"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '';
  expect(select).toContain('<option>welcome</option>');
  expect(select).not.toContain('·');
});
