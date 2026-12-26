import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, useReply } from './Canvas';
import { call, op } from './client';

export function NewSecretDialog({ existingNames = [], initialName = '', onCreated, onClose }) {
  const [name, setName] = useState(initialName), [value, setValue] = useState('');
  const valueRef = useRef(null);
  useEffect(() => { if (initialName) valueRef.current?.focus(); }, [initialName]);
  const [conflictName, setConflictName] = useState(null), [pending, setPending] = useState(false), [error, setError] = useState('');
  const confirm = conflictName === name;
  const replacing = confirm || existingNames.includes(name);
  const close = () => { if (!pending) onClose(); };
  const edit = setter => event => { setter(event.target.value); setConflictName(null); setError(''); };
  const store = async event => {
    event.preventDefault();
    event.stopPropagation();
    if (pending) return;
    if (replacing && !confirm) { setConflictName(name); return; }
    setPending(true);
    setError('');
    try {
      for await (const _ of call(op[confirm ? 'secret set' : 'secret create'], name, value)) {}
    } catch (error) {
      if (!confirm && /already exists/i.test(error.message)) setConflictName(name);
      else setError(error.message);
      setPending(false);
      return;
    }
    setValue('');
    onCreated?.(name);
    onClose();
  };
  return <Dialog className="run-inputs" label="Store a secret" onClose={close}><form onSubmit={store}>
    <h2>Store a secret</h2>
    <label>Name<input aria-label="Secret name" autoFocus={!initialName} required disabled={pending} value={name} onChange={edit(setName)} /></label>
    <label>Value<input ref={valueRef} aria-label="Secret value" autoFocus={!!initialName} type="password" autoComplete="new-password" disabled={pending} value={value} onChange={edit(setValue)} /></label>
    {confirm && <p className="problem" role="alert">A secret named “{name}” already exists. Submit again to replace its stored value.</p>}
    {error && <p className="problem" role="alert">{error}</p>}
    <div className="row"><button type="button" disabled={pending} onClick={close}>Cancel</button>
      <button className="primary" type="submit" disabled={pending}>{pending ? 'Storing…' : replacing ? 'Replace secret' : 'Store secret'}</button></div>
  </form></Dialog>;
}

export function Secrets({ perform, pending, ask, fail, revision = '', presetName = '', presetId = 0 }) {
  const [names, setNames] = useState([]);
  const [dialog, setDialog] = useState(null), lastPreset = useRef(0);
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion(current => current + 1);
  const receiveNames = useCallback(list => setNames(list), [revision, version]);
  useReply(op['secret list'], [], receiveNames, fail);
  useEffect(() => {
    if (!presetId || presetId === lastPreset.current || !presetName) return;
    lastPreset.current = presetId;
    setDialog({ initialName: presetName, id: presetId });
  }, [presetId, presetName]);
  const store = () => setDialog({ initialName: '' });
  const remove = name => ask('Remove secret?', 'Remove secret “' + name + '”? Nodes using it will report that it is missing.', 'Remove secret', () => perform(async () => {
    for await (const _ of call(op['secret remove'], name)) {}
    refresh();
  }, 'secret:' + name));
  return <section className="secrets">
    <header className="page-head">
      <div><h1>Secrets</h1><p className="page-subtitle">Stored values referenced by name; values are never shown again.</p></div>
      <button type="button" className="primary" onClick={store}>+ Store secret</button>
    </header>
    {!names.length ? <div className="empty-state">
      <p>Store a password or API key here, then choose its name in a node’s secret input.</p>
      <button type="button" onClick={store}>Store a secret</button>
    </div> : <section className="list-group">
      <div className="group-heading"><span>Stored secrets</span><span className="group-count">{names.length}</span></div>
      <ul className="list-card item-list">{names.map(name => {
        const working = pending.includes('secret:' + name);
        return <li className="row" key={name} aria-busy={working}>
          <strong>{name}</strong>
          <div className="row-actions">
            <button type="button" className="quiet" disabled={working} onClick={() => setDialog({ initialName: name })}>Replace…</button>
            <button type="button" className="quiet danger-text" disabled={working} onClick={() => remove(name)}>{working ? 'Working…' : 'Remove'}</button>
          </div>
        </li>;
      })}</ul>
    </section>}
    {dialog && <NewSecretDialog key={dialog.id} existingNames={names} initialName={dialog.initialName} onCreated={refresh} onClose={() => setDialog(null)} />}
  </section>;
}
