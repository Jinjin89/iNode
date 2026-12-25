import { useCallback, useEffect, useState } from 'react';
import { Dialog, Field, useReply } from './Canvas';
import { call, op } from './client';
import { commandText } from './model';

export function PluginDetails({ plugin }) {
  return <><strong>{plugin.name} · {plugin.version}</strong>{plugin.source && <small>Source: {plugin.source}</small>}{plugin.doc && <p>{plugin.doc}</p>}<h3>What it says it accesses</h3>
    {plugin.accesses?.length ? <ul>{plugin.accesses.map((text, i) => <li key={i}>{text}</li>)}</ul> : <p>No access description available.</p>}
    {plugin.setup && <small>Setup: {typeof plugin.setup === 'string' ? plugin.setup : commandText(plugin.setup)}</small>}
    {plugin.process && <><small>Program: {commandText(plugin.process)}</small>{Object.entries(plugin.env || {}).map(([key, name]) => <small key={key}>{key} from secret {name}</small>)}</>}</>;
}

export function PluginInspection({ draft, setDraft, change, pending, showSecrets, revision = '' }) {
  const [checked, setChecked] = useState(null), [error, setError] = useState(''), [settled, setSettled] = useState(draft);
  useEffect(() => { const timer = setTimeout(() => setSettled(draft), 300); return () => clearTimeout(timer); }, [draft]);
  const receive = useCallback(plugin => setChecked({ draft: settled, plugin }), [settled]);
  useReply(op['plugins inspect'], [settled], receive, setError);
  const plugin = checked?.plugin, prepared = plugin?.preparation, ready = checked?.draft === draft && !error && !plugin?.error;
  const edit = (name, value) => setDraft({ ...draft, [name]: value });
  return <Dialog className="run-inputs screen-form" label="Install plugin?" onClose={() => setDraft(null)}><form onSubmit={event => { event.preventDefault(); if (ready && plugin?.name) { change(op.add, draft, plugin); setDraft(null); } }}>
    <h2>Install plugin?</h2>{prepared?.message && <p>{prepared.message}</p>}
    {prepared?.editable?.map(field => {
      const value = draft[field.name] ?? field.value;
      return <section className="port" key={field.name}><label>{field.label}</label>{field.kind === 'choice' ? <select aria-label={field.label} required value={value ?? ''} onChange={event => edit(field.name, event.target.value)}>
        <option value="" disabled>Choose</option>{Object.entries(field.choices).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select> : field.kind === 'bindings' ? <>
        {Object.entries(value || {}).map(([key, secret], index, entries) => {
          const update = (name, secret) => edit(field.name, Object.fromEntries(entries.map((entry, i) => i === index ? [name, secret] : entry)));
          return <div className="row" key={index}><label>Variable name<input required aria-label="Variable name" value={key} onChange={event => { const name = event.target.value; event.target.setCustomValidity(name !== key && Object.hasOwn(value, name) ? 'Choose a distinct variable name' : ''); if (event.target.validity.valid) update(name, secret); }} /></label>
            <label>Stored secret<Field port={{ kind: 'secret', type: 'secret' }} value={secret} required references={false} revision={revision} onChange={next => update(key, next ?? '')} /></label>
            <button type="button" onClick={() => edit(field.name, Object.fromEntries(entries.filter((_, i) => i !== index)))}>Remove</button></div>;
        })}
        <div className="row"><button type="button" disabled={Object.hasOwn(value || {}, '')} onClick={() => edit(field.name, { ...value, '': '' })}>Add variable</button><button type="button" className="quiet" onClick={showSecrets}>Manage secrets</button></div>
      </> : <input aria-label={field.label} required value={value ?? ''} onChange={event => edit(field.name, event.target.value)} />}</section>;
    })}
    {plugin?.name && <PluginDetails plugin={{ ...plugin, source: '' }} />}{prepared?.working_dir && <p>Working folder: {prepared.working_dir}</p>}
    {prepared?.manifest && <details><summary>Manifest</summary><pre className="manifest">{JSON.stringify(prepared.manifest, null, 2)}</pre></details>}
    {!ready && !error && !plugin?.error && <p>Inspecting…</p>}{(error || plugin?.error) && <p className="problem" role="alert">{error || plugin.error}</p>}
    <p>Replacing a plugin stops its running process and calls.</p><div className="row"><button type="button" onClick={() => setDraft(null)}>Cancel</button><button type="submit" className="primary" disabled={!ready || !plugin?.name || pending.some(name => name.startsWith('plugin add:'))}>Install plugin</button></div>
  </form></Dialog>;
}

let inspectionSeq = 0;

export function invalidatePluginInspection() { inspectionSeq++; }

export function inspectSourceWith({ source, perform, ask, setDraft, setSourceError, install, canConfirm = () => true }) {
  if (!canConfirm()) return;
  const seq = ++inspectionSeq;
  return perform(async () => {
    setSourceError('');
    try { for await (const plugin of call(op['plugins inspect'], source)) {
      if (seq !== inspectionSeq || !canConfirm()) return;
      if (plugin.preparation?.editable?.length) {
        const existingFolder = typeof source === 'string' && plugin.preparation.input?.source !== source;
        setDraft(existingFolder ? { source } : plugin.preparation.input);
      }
      else ask('Install plugin?', <><PluginDetails plugin={plugin} /><p>Install this plugin in this project? Replacing it stops its running process and calls.</p></>, 'Install plugin', () => install(plugin.source, plugin));
    } } catch (error) { if (seq === inspectionSeq && canConfirm()) setSourceError(error.message); }
  }, 'plugin inspect:' + seq);
}

export function pluginChangeHandler({ perform, setLog, setChanged, onCatalogChanged, onRows }) {
  return (operation, value, confirmed) => perform(async () => {
    try { for await (const text of call(operation, value)) setLog(previous => previous + text); }
    finally {
      try {
        for await (const rows of call(op.plugins)) {
          onRows?.(rows);
          if (!confirmed) continue;
          const installed = rows.findLast(row => row.source === confirmed.source && row.state !== 'missing');
          if (!installed) continue;
          const fields = ['name', 'version', 'accesses', 'process', 'env', 'setup'].filter(key => JSON.stringify(installed[key] ?? []) !== JSON.stringify(confirmed[key] ?? []));
          setChanged(current => ({ ...current, [installed.name]: fields.join(', ') }));
        }
      } finally { await onCatalogChanged?.(true); }
    }
  }, confirmed ? 'plugin add:' + confirmed.name : 'plugin:' + value);
}

export function Plugins({ sources, catalog, onCatalogChanged, revision = '', perform, pending, ask, canConfirm, fail, log, setLog, changed, setChanged, draft, setDraft, showSecrets }) {
  const [rows, setRows] = useState([]), [source, setSource] = useState(''), [sourceError, setSourceError] = useState('');
  const [query, setQuery] = useState(''), [settledQuery, setSettledQuery] = useState(''), [available, setAvailable] = useState([]), [searchError, setSearchError] = useState(''), [searchTick, setSearchTick] = useState(0);
  useEffect(() => { const timer = setTimeout(() => setSettledQuery(query), 200); return () => clearTimeout(timer); }, [query]);
  const receiveAvailable = useCallback(entries => setAvailable(entries || []), [revision, searchTick]);
  useReply(op.plugins, [], setRows, fail, 1000);
  useReply(op.search, [settledQuery], receiveAvailable, setSearchError);
  const change = pluginChangeHandler({ perform, setLog, setChanged, onCatalogChanged, onRows: rows => {
    setRows(rows);
    setSearchTick(value => value + 1);
  } });
  const inspecting = pending.some(name => name.startsWith('plugin inspect'));
  const adding = pending.some(name => name.startsWith('plugin add:'));
  const inspectSource = source => inspectSourceWith({ source, perform, ask, canConfirm, setDraft, setSourceError, install: (value, plugin) => change(op.add, value, plugin) });
  return <section className="plugins">
    <h1>Plugins</h1><p>Plugins add nodes to your project. Enter a folder or a git URL{sources.length > 0 && ', or another source (' + sources.join(', ') + ')'} to see what it will do before installing.</p>
    {log && <section className="install-log"><div className="row"><h2>Install log</h2><button onClick={() => setLog('')}>Dismiss log</button></div><pre className="manifest" role="log" aria-label="Plugin install log">{log}</pre></section>}
    {!rows.length ? <p>Choose a plugin below or enter a source to make its nodes available on Canvas.</p> : <div className="table-scroll"><table>
      <thead><tr><th>Plugin</th><th>State</th><th>Nodes</th><th>Actions</th></tr></thead>
      <tbody>{rows.map(plugin => {
        const working = pending.includes('plugin:' + plugin.name) || pending.includes('plugin add:' + plugin.name);
        return <tr key={plugin.name} aria-busy={working}>
          <td><PluginDetails plugin={plugin} />{changed[plugin.name] && <p className="problem">Changed since confirmation: {changed[plugin.name]}. Review the installed details above.</p>}</td>
          <td>{plugin.state}{plugin.error && <p className="problem">{plugin.error}</p>}</td><td>{catalog.filter(node => node.name.startsWith(plugin.name + '.')).map(node => <div key={node.name}>{node.name}</div>)}</td>
          <td><button disabled={working || inspecting || adding} onClick={() => inspectSource(plugin.source)}>Add again</button><button disabled={working} onClick={() => ask('Remove plugin?', 'Remove plugin “' + plugin.name + '” and its installed files? Workflows using its nodes will report it missing.', 'Remove plugin', () => change(op.remove, plugin.name))}>{working ? 'Working…' : 'Remove'}</button></td>
        </tr>;
      })}</tbody>
    </table></div>}
    <section className="available-plugins">
      <header className="form-heading"><h2>Available plugins</h2><input aria-label="Search available plugins" placeholder="Filter available plugins…" value={query} onChange={event => setQuery(event.target.value)} /></header>
      {searchError && <p className="problem">{searchError}</p>}
      {!available.length ? <p>No matching plugins found.</p> : <div className="table-scroll"><table>
        <thead><tr><th>Plugin</th><th>Source</th><th>Actions</th></tr></thead>
        <tbody>{available.map(entry => <tr key={entry.origin + ':' + entry.source}>
          <td><strong>{entry.name}</strong> <span className="origin-badge">{entry.origin === 'starter' ? 'Starter' : 'Local'}</span><small>{entry.doc}</small></td>
          <td><small>{entry.source}</small></td>
          <td><button type="button" disabled={inspecting || adding} onClick={() => inspectSource(entry.source)}>{entry.installed ? 'Add again' : 'Add'}</button></td>
        </tr>)}</tbody>
      </table></div>}
    </section>
    <form className="screen-form" onSubmit={event => { event.preventDefault(); inspectSource(source); }}>
      <header className="form-heading"><h2>Add a plugin</h2><button className="primary" disabled={inspecting || adding} type="submit">{inspecting ? 'Inspecting…' : adding ? 'Installing…' : 'Add plugin'}</button></header><div className="row"><label>Plugin source<input aria-label="Plugin source" placeholder="Folder path, git URL, or starter:openai" value={source} onChange={event => setSource(event.target.value)} required /></label>
      </div>
    </form>
    {sourceError && <p className="problem">{sourceError}</p>}{draft && <PluginInspection draft={draft} setDraft={setDraft} change={change} pending={pending} showSecrets={showSecrets} revision={revision} />}
  </section>;
}
