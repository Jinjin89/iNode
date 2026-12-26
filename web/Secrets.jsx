import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, useReply } from './Canvas';
import { call, op } from './client';

async function changeSecret(operation, ...args) {
  try { for await (const _ of call(operation, ...args)) {} }
  catch (error) {
    if (operation === op['secret create'] && /already exists/i.test(error.message)) return false;
    throw error;
  }
  return true;
}

export function NewSecretDialog({ existingNames = [], onCreated, onClose }) {
  const [name, setName] = useState(''), [value, setValue] = useState('');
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
      if (!await changeSecret(op[confirm ? 'secret set' : 'secret create'], name, value)) {
        setConflictName(name); setPending(false); return;
      }
    } catch (error) { setError(error.message); setPending(false); return; }
    setValue('');
    onCreated?.(name);
    onClose();
  };
  return <Dialog className="run-inputs" label="Store a secret" onClose={close}><form onSubmit={store}>
    <h2>Store a secret</h2>
    <label>Name<input aria-label="Secret name" autoFocus required disabled={pending} value={name} onChange={edit(setName)} /></label>
    <label>Value<input aria-label="Secret value" type="password" autoComplete="new-password" disabled={pending} value={value} onChange={edit(setValue)} /></label>
    {confirm && <p className="problem" role="alert">A secret named “{name}” already exists. Submit again to replace its stored value.</p>}
    {error && <p className="problem" role="alert">{error}</p>}
    <div className="row"><button type="button" disabled={pending} onClick={close}>Cancel</button>
      <button className="primary" type="submit" disabled={pending}>{pending ? 'Storing…' : replacing ? 'Replace secret' : 'Store secret'}</button></div>
  </form></Dialog>;
}

export function Secrets({ perform, pending, ask, fail, revision = '', presetName = '', presetId = 0 }) {
  const [names, setNames] = useState([]);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const latest = useRef({ name, value });
  latest.current = { name, value };
  const lastPreset = useRef(0), valueRef = useRef(null);
  useEffect(() => {
    if (!presetId || presetId === lastPreset.current || !presetName) return;
    lastPreset.current = presetId;
    setName(presetName);
    setValue('');
    valueRef.current?.focus?.();
  }, [presetId, presetName]);
  const receiveNames = useCallback(list => setNames(list), [revision]);
  useReply(op['secret list'], [], receiveNames, fail);
  const change = (operation, ...args) => perform(async () => {
    const changed = await changeSecret(operation, ...args);
    if (changed && operation !== op['secret remove'] && latest.current.name === args[0] && latest.current.value === args[1]) setValue('');
    for await (const names of call(op['secret list'])) setNames(names);
    if (!changed) confirmReplace(...args);
  }, 'secret:' + args[0]);
  const confirmReplace = (name, value) => ask('Replace secret?', 'Replace the stored value of “' + name + '”? Nodes using this name will receive the new value.', 'Replace secret', () => change(op['secret set'], name, value));
  return <section className="secrets">
    <h1>Secrets</h1><p>A secret is a stored value used by name; its value is never shown again.</p>
    {names.length === 0 && <p>Store a secret below, then choose its name in a node's secret input.</p>}
    <form className="screen-form" onSubmit={event => { event.preventDefault();
      return names.includes(name) ? confirmReplace(name, value) : change(op['secret create'], name, value);
    }}>
      <header className="form-heading"><h2>Store a secret</h2><button className="primary" disabled={pending.includes('secret:' + name)} type="submit">{pending.includes('secret:' + name) ? 'Storing…' : names.includes(name) ? 'Replace secret' : 'Store secret'}</button></header><div className="row">
        <label>Name<input aria-label="Secret name" required value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Value<input ref={valueRef} aria-label="Secret value" type="password" autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} /></label>
      </div>
    </form>
    {names.length > 0 && <div className="table-scroll"><table>
      <thead><tr><th>Name</th><th>Actions</th></tr></thead>
      <tbody>{names.map(name => <tr key={name} aria-busy={pending.includes('secret:' + name)}><td>{name}</td><td>
        <button disabled={pending.includes('secret:' + name)} onClick={() => ask('Remove secret?', 'Remove secret “' + name + '”? Nodes using it will report that it is missing.', 'Remove secret', () => change(op['secret remove'], name))}>{pending.includes('secret:' + name) ? 'Working…' : 'Remove'}</button>
      </td></tr>)}</tbody>
    </table></div>}
  </section>;
}
