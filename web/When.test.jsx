import { afterEach, expect, it, vi } from 'vitest';
import { When } from './When';
import { Field, Messages } from './Canvas';
import { emptyReport } from './model';

const hooks = vi.hoisted(() => ({ slots: [] }));
vi.mock('react', async original => {
  const useState = initial => {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], next => { hooks.slots[i] = typeof next === 'function' ? next(hooks.slots[i]) : next; }];
  };
  return { ...await original(), useState, useRef: current => useState({ current })[0],
    useCallback: fn => fn, useEffect: fn => hooks.effects.push(fn) };
});
vi.mock('./client', () => ({ op: { check: 'check', 'trigger add': 'trigger add' } }));
vi.mock('./Canvas', () => ({
  Field: () => null, Messages: () => null, useShortcuts: () => {},
  useProposal: () => [null, null, null, vi.fn()],
  useReply: (op, [draft], receive) => { if (op === 'check') hooks.check = { draft, receive }; },
}));
afterEach(() => vi.unstubAllGlobals());

function find(tree, match) {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const result = find(child, match);
      if (result) return result;
    }
  } else if (tree?.props) return match(tree) ? tree.props : find(tree.props.children, match);
}

it('keeps files in Run without you and blocks a missing file at its port until replaced', () => {
  vi.stubGlobal('document', { activeElement: null });
  const file = { $file: 'abc', name: 'invoice.pdf', size: 20 };
  const preset = { id: 1, node: 'send', inputs: { attachment: file, subject: '=literal', count: 2 } };
  const catalog = [{ name: 'timer', trigger: true }, { name: 'send', inputs: { attachment: 'file', subject: 'text', count: 'number' } }];
  const perform = vi.fn();
  const draw = () => {
    hooks.index = 0;
    hooks.effects = [];
    const tree = When({ preset, catalog, perform });
    for (const effect of hooks.effects) effect();
    return tree;
  };
  draw();
  find(draw(), el => el.props['aria-label'] === 'Trigger kind').onChange({ target: { value: 'timer' } });
  draw();
  const values = hooks.check.draft.steps.run.in;
  expect(values).toEqual({ attachment: file, subject: '==literal', count: 2 });
  expect(values.attachment).not.toBe(file);
  const problem = { step: '(inline)/run', input: 'attachment', message: 'Stored file was not found' };
  hooks.check.receive({ ...emptyReport, problems: [problem] });
  const tree = draw();
  const port = find(tree, el => el.props.className === 'port' && find(el.props.children, child => child.type === Field && child.props.label === 'attachment'));
  expect(find(port.children, el => el.type === Messages).items).toEqual([problem]);
  const add = tree => find(tree, el => el.props.type === 'submit');
  expect(add(tree).disabled).toBe(true);
  find(tree, el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  draw();
  expect(perform).not.toHaveBeenCalled();
  find(port.children, el => el.type === Field).onChange({ ...file, $file: 'replacement' });
  draw();
  expect(hooks.check.draft.steps.run.in.attachment.$file).toBe('replacement');
  hooks.check.receive(emptyReport);
  expect(add(draw()).disabled).toBeFalsy();
});
