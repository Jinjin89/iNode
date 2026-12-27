import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('throws CallError with the backend message, classification and input problems', async () => {
  vi.stubGlobal('document', { getElementById: () => ({ textContent: '["run"]' }) });
  vi.stubGlobal('location', { hash: '' });
  vi.stubGlobal('sessionStorage', { getItem: () => 'credential' });
  const { call, CallError } = await import('./client');
  const problems = [{ step: '', input: 'limit', message: 'Expected a number' }];
  const line = { error: 'Cannot run', kind: 'conflict', problems };
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(line) + '\n'));
  const reply = call('run').next();
  await expect(reply).rejects.toBeInstanceOf(CallError);
  await expect(reply).rejects.toMatchObject({ message: line.error, kind: line.kind, problems });
});
