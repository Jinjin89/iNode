import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, Field, owner, useReply, useShortcuts } from './Canvas';
import { call, op } from './client';
import { commandText } from './model';

export function PluginDetails({ plugin, compact = false }) {
  return <>{!compact && <strong>{plugin.name} · {plugin.version}</strong>}
    {plugin.source && <small>Source: {plugin.source}</small>}
    {!compact && plugin.doc && <p>{plugin.doc}</p>}
    <h3>What it says it accesses</h3>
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

export function inspectSourceWith({ source, perform, ask, setDraft, setSourceError, install, canConfirm = () => true, onInspected }) {
  if (!canConfirm()) return;
  const seq = ++inspectionSeq;
  return perform(async () => {
    setSourceError('');
    try { for await (const plugin of call(op['plugins inspect'], source)) {
      if (seq !== inspectionSeq || !canConfirm()) return;
      onInspected?.();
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

function pluginState(plugin) {
  if (plugin.error || plugin.state === 'unavailable' || plugin.state === 'missing') return 'failed';
  return plugin.state === 'starting' ? 'running' : 'done';
}

export function Plugins({ sources, catalog, onCatalogChanged, revision = '', perform, pending, ask, canConfirm, fail, log, setLog, changed, setChanged, draft, setDraft, showSecrets }) {
  const [rows, setRows] = useState([]), [source, setSource] = useState(''), [sourceError, setSourceError] = useState('');
  const [addOpen, setAddOpen] = useState(false), search = useRef(null);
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
  const inspectSource = source => inspectSourceWith({
    source, perform, ask, canConfirm, setDraft, setSourceError,
    onInspected: () => setAddOpen(false), install: (value, plugin) => change(op.add, value, plugin),
  });
  const cancelAdd = () => {
    invalidatePluginInspection();
    setSourceError('');
    setAddOpen(false);
  };
  useShortcuts({
    find: () => {
      const input = search.current;
      if (!input) return false;
      input.closest('details').open = true;
      input.focus();
    },
    close: () => {
      if (!query) return false;
      setQuery('');
    },
  }, event => !event.isComposing && !owner());
  const installed = [...rows].sort((a, b) => Number(pluginState(b) === 'failed') - Number(pluginState(a) === 'failed'));
  return <section className="plugins">
    <header className="page-head">
      <div><h1>Plugins</h1><p className="page-subtitle">Add nodes from a folder or git URL{sources.length > 0 && ', or ' + sources.join(', ')}.</p></div>
      <button type="button" className="primary" disabled={inspecting || adding} onClick={() => { setSource(''); setSourceError(''); setAddOpen(true); }}>+ Add plugin</button>
    </header>
    {log && <details open className="install-log">
      <summary className="row">Install log<button type="button" className="quiet" onClick={event => { event.preventDefault(); setLog(''); }}>Dismiss</button></summary>
      <pre className="manifest" role="log" aria-label="Plugin install log">{log}</pre>
    </details>}
    {!addOpen && sourceError && <p className="problem" role="alert">{sourceError}</p>}
    {installed.length > 0 && <details className="list-group" open>
      <summary className="group-heading"><span>Installed</span><span className="group-count">{installed.length}</span></summary>
      <ul className="list-card item-list">{installed.map(plugin => {
        const working = pending.includes('plugin:' + plugin.name) || pending.includes('plugin add:' + plugin.name);
        const pluginNodes = catalog.filter(node => node.name.startsWith(plugin.name + '.'));
        return <li className="plugin-card" key={plugin.name} aria-busy={working}>
          <header className="row">
            <strong>{plugin.name}</strong><small className="version">{plugin.version}</small>
            <span className={'state ' + pluginState(plugin)}>{plugin.state}</span>
            <small>{pluginNodes.length} {pluginNodes.length === 1 ? 'node' : 'nodes'}</small>
            <div className="row-actions">
              <button type="button" className="quiet" disabled={working || inspecting || adding} onClick={() => inspectSource(plugin.source)}>Reinstall</button>
              <button type="button" className="quiet danger-text" disabled={working} onClick={() => ask('Remove plugin?', 'Remove plugin “' + plugin.name + '” and its installed files? Workflows using its nodes will report it missing.', 'Remove plugin', () => change(op.remove, plugin.name))}>{working ? 'Working…' : 'Remove'}</button>
            </div>
          </header>
          {plugin.doc && <p className="item-doc">{plugin.doc}</p>}
          {plugin.error && <p className="problem">{plugin.error}</p>}
          {changed[plugin.name] && <p className="problem">Changed since confirmation: {changed[plugin.name]}. Review the installed details below.</p>}
          {pluginNodes.length > 0 && <div className="chip-list">{pluginNodes.map(node => <span key={node.name}>{node.name}</span>)}</div>}
          <details className="item-details"><summary>Accesses &amp; program</summary><PluginDetails plugin={plugin} compact /></details>
        </li>;
      })}</ul>
    </details>}
    <details className="list-group available-plugins" open={!rows.length || !!query}>
      <summary className="group-heading"><span>Available</span><span className="group-count">{available.length}</span></summary>
      <input ref={search} aria-label="Search available plugins" placeholder="Filter available plugins…" value={query}
        onChange={event => setQuery(event.target.value)} />
      {searchError ? <p className="problem" role="alert">{searchError}</p> : !available.length ? <p>No matching plugins found.</p> :
        <ul className="list-card item-list">{available.map(entry => <li className="row" key={entry.origin + ':' + entry.source}>
          <div><strong>{entry.name}</strong><span className="origin-badge">{entry.origin === 'starter' ? 'Starter' : 'Local'}</span>
            <small>{entry.doc}</small><small className="item-meta">{entry.source}</small></div>
          <button type="button" disabled={inspecting || adding} onClick={() => inspectSource(entry.source)}>{entry.installed ? 'Reinstall' : 'Add'}</button>
        </li>)}</ul>}
    </details>
    {addOpen && <Dialog className="run-inputs" label="Add plugin" onClose={cancelAdd}>
      <form onSubmit={event => { event.preventDefault(); if (!inspecting && !adding) return inspectSource(source); }}>
        <h2>Add plugin</h2>
        <label>Plugin source<input aria-label="Plugin source" placeholder="Folder path, git URL, or starter:openai" autoFocus required
          disabled={inspecting} value={source} onChange={event => { setSource(event.target.value); setSourceError(''); }} /></label>
        {sourceError && <p className="problem" role="alert">{sourceError}</p>}
        <div className="row"><button type="button" onClick={cancelAdd}>Cancel</button>
          <button type="submit" className="primary" disabled={inspecting || adding}>{inspecting ? 'Inspecting…' : 'Inspect'}</button></div>
      </form>
    </Dialog>}
    {draft && <PluginInspection draft={draft} setDraft={setDraft} change={change} pending={pending} showSecrets={showSecrets} revision={revision} />}
  </section>;
}
