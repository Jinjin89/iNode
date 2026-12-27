import { expect, it, vi } from 'vitest';
import { NewSecretDialog } from './Secrets';
import { call } from './client';

const hooks = vi.hoisted(() => ({}));
vi.mock('react', () => ({
  useEffect: () => {}, useRef: current => ({ current }),
  useState: initial => {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = initial;
    return [hooks.slots[i], value => { hooks.slots[i] = value; }];
  },
}));
vi.mock('./Canvas', () => ({ Dialog: () => null }));
vi.mock('./client', () => ({
  op: { 'secret create': 'secret create', 'secret set': 'secret set' }, call: vi.fn(),
}));

it.each(['exists', undefined])('offers replacement only for a duplicate secret classification (%s)', async kind => {
  hooks.slots = [];
  const onClose = vi.fn();
  const form = () => {
    hooks.index = 0;
    return NewSecretDialog({ initialName: 'key', onClose }).props.children.props;
  };
  const submit = () => form().onSubmit({ preventDefault() {}, stopPropagation() {} });
  const message = kind ? 'Name taken' : 'Directory already exists';
  call.mockImplementationOnce(async function* () { throw Object.assign(new Error(message), { kind }); })
    .mockImplementationOnce(async function* () {});
  await submit();
  expect(call).toHaveBeenLastCalledWith('secret create', 'key', '');
  const alert = form().children.find(child => child?.props?.role === 'alert');
  expect([alert.props.children].flat().join('')).toContain(kind ? 'Submit again to replace' : message);
  expect(onClose).not.toHaveBeenCalled();
  await submit();
  expect(call).toHaveBeenLastCalledWith(kind ? 'secret set' : 'secret create', 'key', '');
  expect(onClose).toHaveBeenCalledOnce();
});
