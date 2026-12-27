import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { call, op } from './client';
import { diagnosticAction, diagnosticSecretName, shortcut } from './model';

const noError = { message: '', token: null };

export function useErrorMessage(initial = '') {
  const [state, setState] = useState(() => initial ? { message: initial, token: {} } : noError);
  const fail = useCallback((message, error, meta) => {
    // A retry owns only its original alert, even if another failure has the same text.
    if (message === '' && meta?.clearToken) {
      setState(current => current.token === meta.clearToken ? noError : current);
    } else setState(message ? { message, token: meta?.token ?? {} } : noError);
  }, []);
  return [state.message, fail];
}

export function useReply(operation, args, receive, fail, retry = false) {
  const refresh = useRef(null), failedToken = useRef(null);
  const deps = [...args, receive, fail];
  useEffect(() => {
    if (!operation) return;
    let current = true, stream, timer, queued = false;
    let latest = { args, receive, fail };
    const read = async () => {
      if (stream) { queued = true; return; }
      clearTimeout(timer);
      const { args, receive, fail } = latest;
      if (failedToken.current) {
        fail('', undefined, { clearToken: failedToken.current });
        failedToken.current = null;
      } else if (!retry) fail('');
      try {
        stream = call(operation, ...args);
        for await (const value of stream) if (current) receive(value);
      } catch (error) {
        if (!current) return;
        if (retry) {
          failedToken.current = {};
          fail(error.message, error, { token: failedToken.current });
          if (!queued) timer = setTimeout(read, 1500);
        } else fail(error.message, error);
      } finally {
        stream = null;
        if (current && queued) { queued = false; read(); }
      }
    };
    // A push during a list read requests one trailing snapshot. Other reads
    // still cancel immediately when their destination changes.
    if (retry) refresh.current = request => { latest = request; read(); };
    else read();
    return () => {
      current = false;
      refresh.current = null;
      clearTimeout(timer);
      stream?.return();
    };
  }, [operation, retry, ...deps.map(dep => retry ? null : dep)]);
  useEffect(() => {
    if (retry) refresh.current?.({ args, receive, fail });
  }, [operation, retry, ...deps]);
}

export const press = action => { document.activeElement?.blur(); requestAnimationFrame(action); };

const watchers = new Set();
export const watchDialogs = watcher => { watchers.add(watcher); return () => watchers.delete(watcher); };
export const owner = () => [...document.querySelectorAll('dialog[open]')].at(-1) ?? null;
export const ownsPage = () => !owner() || !!owner().querySelector('.canvas-layout[data-editable]');

export function useShortcuts(handlers, own) {
  useEffect(() => {
    const key = event => {
      if (event.defaultPrevented || own && !own(event)) return;
      const typed = !!event.target.closest('input, textarea, select, [contenteditable]'), act = handlers[shortcut(event, typed)];
      if (act && act(event, typed) !== false) event.preventDefault();
    };
    // A key bubbles to document before window, so a canvas answers before the page.
    const target = own ? document : window;
    target.addEventListener('keydown', key);
    return () => target.removeEventListener('keydown', key);
  });
}

export function Dialog({ label, onClose, className, closedby, children }) {
  const ref = useRef(null);
  useEffect(() => { const dialog = ref.current, from = document.activeElement; dialog.showModal(); watchers.forEach(watcher => watcher()); return () => { dialog.close(); watchers.forEach(watcher => watcher()); if (from?.isConnected) from.focus(); }; }, []);
  return createPortal(<dialog ref={ref} className={className} aria-label={label} closedby={closedby} onSubmit={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onDragOver={event => event.stopPropagation()} onDrop={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); onClose(); }}>{children}</dialog>, document.body);
}

export function DiagnosticAction({ message, onSecrets, onPlugins }) {
  const target = message ? diagnosticAction(message) : undefined;
  if (target === 'Secrets' && onSecrets) {
    const name = diagnosticSecretName(message);
    return <button type="button" className="quiet diagnostic-action" onClick={() => name ? onSecrets(name) : onSecrets()}>Open Secrets</button>;
  }
  if (target === 'Plugins' && onPlugins) return <button type="button" className="quiet diagnostic-action" onClick={onPlugins}>Open Plugins</button>;
  return null;
}

// Keep the latest list between screens and share an in-flight read with every open field.
const secretLists = new Map();
function publishSecrets(entry, names, failure = null) {
  entry.names = names;
  entry.failure = failure;
  for (const notify of entry.listeners) notify(names, failure);
}

async function readSecrets(entry) {
  const changes = entry.changes = new Map();
  try {
    for await (const names of call(op['secret list'])) {
      const current = new Set(names);
      for (const [name, present] of changes) present ? current.add(name) : current.delete(name);
      publishSecrets(entry, [...current].sort());
    }
    entry.loaded = true;
  } catch (error) {
    publishSecrets(entry, entry.names, { error, token: {} });
    if (entry.listeners.size) entry.timer = setTimeout(() => {
      entry.timer = null;
      readSecrets(entry);
    }, 1500);
  } finally {
    entry.changes = null;
  }
}

export function invalidateSecrets(keepRevision) {
  for (const [key, entry] of secretLists) {
    if (key === keepRevision) continue;
    if (entry.listeners.size) entry.expired = true;
    else secretLists.delete(key);
  }
}

export function useSecretNames(revision = '', fail, enabled = true) {
  const [names, setNames] = useState(() => enabled
    ? secretLists.get(revision)?.names ?? [...secretLists.values()].at(-1)?.names ?? [] : []);
  const failedToken = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    const previous = [...secretLists.values()].at(-1);
    const entry = secretLists.get(revision) || { names: previous?.names ?? names, listeners: new Set(), loaded: false, failure: null };
    invalidateSecrets(revision);
    secretLists.set(revision, entry);
    const notify = (list, failure) => {
      setNames(list);
      const token = failure?.token ?? null;
      if (token === failedToken.current) return;
      if (failure) fail?.(failure.error.message, failure.error, { token });
      else fail?.('', undefined, { clearToken: failedToken.current });
      failedToken.current = token;
    };
    entry.listeners.add(notify);
    notify(entry.names, entry.failure);
    if (!entry.loaded && !entry.changes && !entry.timer) readSecrets(entry);
    return () => {
      entry.listeners.delete(notify);
      if (entry.listeners.size) return;
      clearTimeout(entry.timer);
      entry.timer = null;
      if (entry.expired || entry.mutated || entry.failure) secretLists.delete(revision);
    };
  }, [revision, enabled, fail]);
  return names;
}

function changeSecret(name, present) {
  for (const [key, entry] of secretLists) {
    if (!entry.listeners.size) { secretLists.delete(key); continue; }
    entry.mutated = true;
    entry.changes?.set(name, present);
    const names = new Set(entry.names);
    if (present) names.add(name);
    else names.delete(name);
    publishSecrets(entry, [...names].sort(), entry.failure);
  }
}

export const addSecretName = name => changeSecret(name, true);
export const removeSecretName = name => changeSecret(name, false);
