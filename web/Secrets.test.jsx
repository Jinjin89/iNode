import { afterEach, expect, it, vi } from 'vitest';
import { NewSecretDialog } from './Secrets';
import { call } from './client';
import { addSecretName, removeSecretName, invalidateSecrets, useErrorMessage, useSecretNames } from './ui';

const hooks = vi.hoisted(() => ({}));
vi.mock('react', () => {
  const useState = initial => {
    const slots = hooks.slots, i = hooks.index++;
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
    return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
  };
  return {
    useCallback: fn => fn,
    useEffect: effect => { if (hooks.effects) hooks.effects.push(effect); },
    useRef: current => useState({ current })[0], useState,
  };
});
vi.mock('./client', () => ({
  op: { 'secret list': 'secret list', 'secret create': 'secret create', 'secret set': 'secret set' }, call: vi.fn(),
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

afterEach(() => {
  hooks.effects = null;
  invalidateSecrets();
  call.mockReset();
  vi.useRealTimers();
});

function subscriber(fail = vi.fn()) {
  const slots = [];
  let stop;
  const render = revision => {
    hooks.index = 0;
    hooks.slots = slots;
    hooks.effects = [];
    const names = useSecretNames(revision, fail);
    if (revision !== undefined) {
      stop?.();
      stop = hooks.effects[0]();
    }
    return names;
  };
  return { render, stop: () => stop(), fail };
}

it('keeps previous names visible until a new revision finishes reading', async () => {
  const delayed = Promise.withResolvers();
  call.mockImplementationOnce(async function* () { yield ['first']; })
    .mockImplementationOnce(async function* () { yield delayed.promise; });
  const field = subscriber();
  field.render('r1');
  await vi.waitFor(() => expect(field.render()).toEqual(['first']));
  invalidateSecrets();
  field.render('r2');
  expect(field.render()).toEqual(['first']);
  delayed.resolve(['next']);
  await vi.waitFor(() => expect(field.render()).toEqual(['next']));
  field.stop();
});

it.each(['add', 'remove', 'watch'])('refetches when a previous fingerprint returns after a local or external change (%s)', async mode => {
  const original = mode === 'add' ? [] : ['token'];
  call.mockImplementation(async function* () { yield original; });
  const first = subscriber();
  first.render('same');
  await vi.waitFor(() => expect(first.render()).toEqual(original));
  await Promise.resolve();
  if (mode === 'add') addSecretName('token');
  if (mode === 'remove') removeSecretName('token');
  first.stop();
  if (mode === 'watch') invalidateSecrets('intermediate');
  const next = subscriber();
  next.render('same');
  expect(call).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(next.render()).toEqual(original));
  next.stop();
});

it('shares a single retry, clears the recovered error and cancels retries on final unsubscribe', async () => {
  vi.useFakeTimers();
  const offline = async function* () { throw new Error('Failed to fetch'); };
  call.mockImplementationOnce(offline).mockImplementationOnce(async function* () { yield ['token']; })
    .mockImplementationOnce(offline);
  const a = subscriber(), b = subscriber();
  a.render('r1');
  b.render('r1');
  await vi.advanceTimersByTimeAsync(1499);
  expect(call).toHaveBeenCalledTimes(1);
  expect(a.fail).toHaveBeenLastCalledWith('Failed to fetch', expect.any(Error), { token: expect.any(Object) });
  const { token } = a.fail.mock.lastCall[2];
  expect(b.fail.mock.lastCall[2].token).toBe(token);
  await vi.advanceTimersByTimeAsync(1);
  expect(call).toHaveBeenCalledTimes(2);
  expect(a.render()).toEqual(['token']);
  expect(b.render()).toEqual(['token']);
  for (const field of [a, b]) {
    expect(field.fail).toHaveBeenLastCalledWith('', undefined, { clearToken: token });
    expect(field.fail.mock.lastCall[2].clearToken).toBe(token);
  }
  a.stop();
  b.render('r2');
  await vi.advanceTimersByTimeAsync(10);
  b.stop();
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(3);
});

it.each(['', 'secret changed on disk', 'Failed to fetch'])('clears only the secret read error on recovery (newer error %s)', async newer => {
  vi.useFakeTimers();
  const slots = [];
  const alert = () => {
    hooks.slots = slots;
    hooks.index = 0;
    return useErrorMessage();
  };
  const [, fail] = alert();
  const field = subscriber(fail);
  call.mockImplementationOnce(async function* () { throw new Error('Failed to fetch'); })
    .mockImplementationOnce(async function* () { yield ['token']; });
  field.render('r1');
  await vi.advanceTimersByTimeAsync(10);
  expect(alert()[0]).toBe('Failed to fetch');
  if (newer) fail(newer);
  await vi.advanceTimersByTimeAsync(1500);
  expect(field.render()).toEqual(['token']);
  expect(alert()[0]).toBe(newer);
  field.stop();
});
