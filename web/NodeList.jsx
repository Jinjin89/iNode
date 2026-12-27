import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { op } from './client';
import { brief, filterPlugins, groups, kind, objectFields, tip, type } from './model';
import { useReply } from './ui';

export const nodeMime = 'application/x-inode-node';

export function AvailablePlugins({ entries, onAdd, collapsed = false }) {
  if (!onAdd || !entries.length) return null;
  return <details className="catalog-plugins" open={!collapsed}>
    <summary>Available plugins</summary>
    {entries.map(entry => <div className="node-entry" key={entry.source}>
      <div><strong>{entry.name}</strong> <span className="origin-badge">{entry.origin === 'starter' ? 'Starter' : 'Local'}</span>
        <small>{entry.doc}</small></div>
      <button type="button" title={'Add ' + entry.name} onClick={() => onAdd(entry.source)}>Add</button>
    </div>)}
  </details>;
}

export function NodeList({ catalog, onAdd, onOpen, opening, availablePlugins = [], onAddPlugin, onInspect, onRunNode, onRemoveWorkflow, removingWorkflows = [], onCollapse }) {
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState(new Set());
  const [detail, showDetail] = useState(null);
  const [described, setDescribed] = useState(null);
  const [error, setError] = useState('');
  const anchor = useRef(null), popup = useRef(null), sidebar = useRef(null);
  const [detailTop, setDetailTop] = useState(0);
  const inspect = (event, node) => {
    anchor.current = event.currentTarget;
    if (detail !== node) { setError(''); setDescribed(null); showDetail(node); }
  };
  useLayoutEffect(() => {
    if (!detail || !sidebar.current || !popup.current || !anchor.current) return;
    const place = () => {
      const box = sidebar.current.getBoundingClientRect();
      const top = anchor.current.getBoundingClientRect().top - box.top;
      setDetailTop(Math.max(0, Math.min(top, box.height - popup.current.offsetHeight)));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(sidebar.current);
    observer.observe(popup.current);
    return () => observer.disconnect();
  }, [detail, described, error]);
  useEffect(() => { showDetail(null); setDescribed(null); setError(''); }, [catalog]);
  const describeDetail = useCallback(result => setDescribed(result), [detail]);
  useReply(detail && !detail.problem && op.show, [detail?.name], describeDetail, setError);
  const info = described?.name === detail?.name ? described : detail;
  const matches = groups(catalog, search), plugins = filterPlugins(availablePlugins, search);
  const signature = (name, port, nested = false) => {
    const label = port?.type || kind(port) || type(port);
    return <div key={name} className={'node-port' + (nested ? ' sub-port' : '')}>
      <span>{name}</span><small><span className="type-dot" style={{ background: 'var(--type-' + (kind(port) || label) + ', var(--type-any))' }} />{label}</small>
      {(port?.optional || port?.default !== undefined) && <small className="origin-badge">
        {port.optional && 'optional'}{port.optional && port.default !== undefined && ' · '}{port.default !== undefined && 'default ' + brief(port.default, port)}
      </small>}
    </div>;
  };
  const actions = node => {
    const run = !node.problem && onRunNode;
    const open = !node.problem && node.workflow && (node.version ? onOpen : onInspect);
    const remove = node.version && onRemoveWorkflow;
    if (!run && !open && !remove) return null;
    return <div className="node-actions">
      {run && <button type="button" className="quiet node-open" title={'Run ' + node.name}
        onClick={event => event?.currentTarget ? run(node.name, event.currentTarget) : run(node.name)}>Run</button>}
      {open && <button type="button" className="quiet node-open" disabled={opening} onClick={() => open(node.name)}>{node.version ? 'Open' : 'Inspect'}</button>}
      {remove && <button type="button" className="quiet node-open danger-text" aria-label={'Remove workflow ' + node.name}
        disabled={removingWorkflows.includes('workflow remove:' + node.name)} onClick={() => remove(node)}>Remove</button>}
    </div>;
  };
  return <aside ref={sidebar} className="catalog" onMouseLeave={() => showDetail(null)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) showDetail(null); }}>
    <header><h2>Nodes</h2>{onCollapse && <button type="button" className="quiet" title={tip('catalog', 'Hide nodes')} aria-label="Hide nodes" onClick={onCollapse}>‹</button>}</header>
    <input aria-label="Find a node" placeholder="Find a node…" value={search} onChange={event => {
      showDetail(null); setSearch(event.target.value);
      if (event.target.value.trim()) setCollapsed(new Set());
    }}
      onKeyDown={event => {
        if (event.key === 'Enter' && onAdd && !event.nativeEvent?.isComposing && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) {
          const first = matches.flatMap(([group, nodes]) => collapsed.has(group) ? [] : nodes).find(node => !node.problem);
          if (first) { event.preventDefault(); onAdd(first.name); }
        }
        if (event.key === 'Escape') { event.preventDefault(); event.currentTarget.blur(); }
      }} />
    <p>{onAdd ? 'Click a node to add a step, or drag it onto the canvas or a box.' : 'Inspect a node’s inputs and outputs here, or open a workflow to edit it.'}</p>
    <div className="node-list" onScroll={() => showDetail(null)}>{matches.map(([group, nodes]) => <details className="node-group" key={group} open={!collapsed.has(group)}
      onToggle={event => {
        const open = event.currentTarget.open;
        if (!open) showDetail(null);
        setCollapsed(previous => {
          if (previous.has(group) === !open) return previous;
          const next = new Set(previous);
          if (open) next.delete(group);
          else next.add(group);
          return next;
        });
      }}>
      <summary><span>{group}</span><span className="group-count">{nodes.length}</span></summary>{nodes.map(node =>
      <div className={'node-entry' + (node.problem ? ' is-broken' : '')} key={node.name} tabIndex={node.problem ? 0 : undefined}
        onMouseEnter={event => inspect(event, node)} onFocus={event => inspect(event, node)}>
        <button type="button" className="node-add" disabled={!onAdd || !!node.problem} title={node.problem || 'Add a step using ' + node.name} draggable={!!onAdd && !node.problem}
          onDragStart={node.problem ? undefined : event => { event.dataTransfer.setData(nodeMime, node.name); event.dataTransfer.effectAllowed = 'copy'; showDetail(null); }}
          onClick={node.problem ? undefined : () => onAdd(node.name)}>
          <strong>{node.name}</strong><small>{node.problem ? 'Broken' : node.doc}</small>
        </button>
        {actions(node)}
      </div>)}</details>)}
      {search.trim() && !matches.length && !plugins.length && <p className="empty-search">No matching nodes or plugins.</p>}
      <AvailablePlugins entries={plugins} onAdd={onAddPlugin} collapsed={!search.trim()} />
    </div>
    {detail && <div className="node-detail" ref={popup} style={{ '--detail-top': detailTop + 'px' }} role="tooltip">
      <strong>{detail.name}</strong>{detail.workflow && <small className="origin-badge">Workflow</small>}<p>{info.doc || detail.doc}</p>
      {detail.problem ? <><p className="problem">{detail.problem}</p>
        {detail.version && <p>Save a workflow named “{detail.name}” to replace the broken file.</p>}</>
        : ['inputs', 'outputs'].map(key => <div key={key}><h4>{key === 'inputs' ? 'Inputs' : 'Outputs'}</h4>
        {Object.entries(info[key] || {}).map(([name, port]) => <Fragment key={name}>{signature(name, port)}
          {objectFields(port).map(([sub, field]) => signature(sub, field, true))}</Fragment>)}
        {!Object.keys(info[key] || {}).length && <small>{info === detail && detail.workflow && !error ? 'Checking…' : 'None'}</small>}
      </div>)}
      {error && <p className="problem">{error}</p>}
    </div>}
  </aside>;
}
