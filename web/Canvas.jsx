import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Background, BaseEdge, ControlButton, Controls, getBezierPath, Handle, Position, ReactFlow, ReactFlowProvider, applyNodeChanges, getNodesBounds, getViewportForBounds, useKeyPress, useStore, useReactFlow, useUpdateNodeInternals } from '@xyflow/react';
import { add, content, diagnosticAction, extractChoices, graph, handle, parseHandle, portAt, problems, rename, resolveBoxInputs, set, type, kind, box, inputs as nodeInputs, reference, connectAt, emptyReport, emptyValue, escapeLiteralFallback, expose, move, groups, connectionProblem, unique, workflowDescription, nodeName, objectFields, reveal, cardGeometry, fileInput, fileLabel, fileValue, copy, paste, clipboard, shortcut, tip, created, extend, place, neighbour, stepLabel } from './model';
import { call, op } from './client';
import { Duration, Value } from './Value';
import { Icon } from './Icon';
import { NewSecretDialog } from './Secrets';
import { activeReferences, brief, cardDropOptions, diagnosticSecretName, splice, upstreamScope, shortSource, describe, exposedOutputName, firstMissingRequiredInput, problemTarget, referenceTarget, renameObjectKey, validInlineWorkflow, valueAt } from './model';
import { addBoundaryCard, boundaryCards, deleteBoundaryPort, filterPlugins, INPUT_TYPE_PRESETS, isBoxPort, lastFinishedStep, movePortToCard, parseBoundaryCard, removeOrPromoteBoundaryCard, renameBoundaryCard, workflowOutputSources } from './model';

export function useReply(operation, args, receive, fail, interval = 0) {
  useEffect(() => {
    if (!operation) return;
    let current = true, stream, timer;
    const page = interval > 0 && typeof document !== 'undefined' ? document : null;
    fail('');
    const read = async () => {
      if (!current || page?.hidden) return;
      const reply = stream = call(operation, ...args);
      try { for await (const value of reply) if (current && stream === reply) receive(value); }
      catch (error) { if (current && stream === reply) fail(error.message, error); }
      if (current && stream === reply && interval && !page?.hidden) timer = setTimeout(read, interval);
    };
    const stop = () => {
      clearTimeout(timer);
      stream?.return();
      stream = null;
    };
    const visibility = () => { stop(); read(); };
    page?.addEventListener('visibilitychange', visibility);
    read();
    return () => { current = false; page?.removeEventListener('visibilitychange', visibility); stop(); };
  }, [operation, ...args, receive, fail, interval]);
}

// Compare only workflow and step notes. A port or object property named "doc" is data.
function structure(key) {
  if (!key.includes('"doc":')) return key;
  const workflow = JSON.parse(key);
  const omitNotes = flow => {
    delete flow.doc;
    for (const step of Object.values(flow.steps || {})) if (step) delete step.doc;
  };
  omitNotes(workflow);
  // Nested editors also update their enclosing workflow on each keystroke.
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    const use = value.use;
    if (use && typeof use === 'object' && (use.steps || use.inputs || use.outputs)) omitNotes(use);
    for (const child of Object.values(value)) visit(child);
  };
  visit(workflow);
  return JSON.stringify(workflow);
}

export function useCheckDelay(key, revision, immediate, flushRef) {
  const previous = useRef(null);
  const [sequence, advance] = useState(0);
  const flush = useCallback(() => advance(n => n + 1), []);
  const request = useMemo(() => ({ key, revision, structure: structure(key) }), [key, revision]);
  const last = previous.current;
  const waiting = !immediate && last?.sequence === sequence && last.revision === revision && last.key !== key && last.structure === request.structure;
  useEffect(() => {
    if (!waiting) {
      previous.current = { ...request, sequence };
      return;
    }
    const timer = setTimeout(flush, 250);
    return () => clearTimeout(timer);
  }, [request, waiting, sequence, flush]);
  useLayoutEffect(() => {
    if (!flushRef) return;
    flushRef.current = flush;
    return () => { flushRef.current = null; };
  }, [flush, flushRef]);
  return [waiting, flush];
}

export function useProposal(workflow, onEdit, scope = '(inline)', revision = '', drafts, draftPrefix, onAccepted) {
  const [notice, setNotice] = useState(null), latest = useRef({ workflow, onEdit, revision }), connecting = useRef(0);
  latest.current = { workflow, onEdit, revision, drafts, draftPrefix };
  useEffect(() => () => { connecting.current++; }, []);
  useEffect(() => { if (!onEdit) { connecting.current++; setNotice(null); } }, [onEdit]);
  useEffect(() => { if (notice && !notice.checking) { const timer = setTimeout(() => setNotice(null), 6000); return () => clearTimeout(timer); } }, [notice]);
  const propose = async (build, rescue, probing = false) => {
    const valid = [];
    if (!latest.current.onEdit) return;
    const attempt = ++connecting.current, before = latest.current.workflow, startRevision = latest.current.revision, tries = [].concat(build(before));
    const edit = next => latest.current.onEdit(current => ({ ...next, view: next.view === before.view ? current.view : next.view }));
    let next, reason;
    const show = (message, checking = false) => setNotice({ path: !probing && !rescue && next?.path && handle(next.socket || next.path), message, checking });
    // A field can become invalid during check without changing the workflow.
    const blocked = () => {
      const { drafts, draftPrefix } = latest.current;
      if (!(next?.paths || [next?.path]).some(path => hasOverlappingInvalidDraft(drafts, path, draftPrefix))) return false;
      setNotice({ message: finishDraft });
      return true;
    };
    const stale = () => {
      const current = latest.current;
      if (attempt !== connecting.current || !current.onEdit || blocked()) return true;
      const sameView = (!probing && next?.workflow.view === before.view) || JSON.stringify(before.view) === JSON.stringify(current.workflow.view);
      if (sameView && content(before) === content(current.workflow) && current.revision === startRevision) return false;
      show(latest.current.revision !== startRevision ? 'The project changed; try again.' : 'The workflow changed; try again.');
      return true;
    };
    for (next of tries) {
      if (blocked()) return;
      show('Checking change…', true);
      try {
        for await (const report of call(op.check, JSON.parse(content(next.workflow)))) {
          if (stale()) return;
          const problem = (next.paths || [next.path]).map(path => connectionProblem(report, path, scope)).find(Boolean);
          if (problem) {
            reason ??= problem.message;
            if (!probing) show(problem.message);
          } else if (probing) valid.push(next);
          else {
            setNotice(null);
            edit(next.workflow);
            onAccepted?.({ document: content(next.workflow), revision: startRevision, report });
            return true;
          }
          break;
        }
      } catch (error) { if (attempt === connecting.current) show(error.message); return; }
      if (stale()) return;
    }
    if (stale()) return;
    if (probing) { setNotice(null); return { valid, firstReason: reason }; }
    if (rescue) { const { workflow, message } = rescue(reason, tries[0]); edit(workflow); setNotice({ message }); return false; }
  };
  const tell = (message, kind = 'problem') => setNotice({ message, kind });
  const cancel = () => { connecting.current++; setNotice(null); };
  const probe = tries => propose(() => tries, undefined, true);
  return [notice, propose, tell, cancel, probe];
}

export const press = action => { document.activeElement?.blur(); requestAnimationFrame(action); };

const watchers = new Set(), watch = watcher => { watchers.add(watcher); return () => watchers.delete(watcher); };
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

const docText = node => typeof node?.doc === 'string' ? node.doc : '';

function InlineEditor({ workflow, onEdit, catalog, onOpen, onSave, onUse, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', trail = ['Workflow'], label, children, availablePlugins, onAddPlugin, workflowName }) {
  const [opened, open] = useState(false), latest = useRef(workflow);
  const visit = useRef({}), flushCheck = useRef(null);
  latest.current = workflow;
  const valid = validInlineWorkflow(workflow);
  return <><button type="button" className="open-box nodrag" onClick={() => open(true)}>Open · Steps: {Object.keys(workflow?.steps || {}).length}</button>
    {opened && <Dialog className="box-editor" label="Inline workflow" onClose={() => open(false)}>
      <div className="toolbar"><nav aria-label="Workflow path">{trail.join(' › ')} › <strong aria-current="page">{label}</strong></nav>
        <input className="toolbar-description" aria-label="Inline workflow description" placeholder="What does this box workflow do?" value={docText(workflow)}
          onFocus={() => { visit.current = {}; }} onBlur={() => flushCheck.current?.()} onChange={event => { const doc = event.target.value; onEdit(current => set(current, ['doc'], doc || undefined), visit.current); }} />
        {onSave && <button type="button" onClick={() => onSave(() => latest.current, async name => { const accepted = await onUse(name); open(false); return accepted; })}>Save as</button>}
        <button type="button" title={tip('close', 'Back')} onClick={() => open(false)}>Back</button></div>
      {children}
      {valid ? <Canvas workflow={workflow} workflowName={workflowName} catalog={catalog} onEdit={onEdit} flushRef={flushCheck} onOpen={onOpen} onSave={onSave} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} onManageSecrets={onManageSecrets && ((...args) => { open(false); onManageSecrets(...args); })} onOpenPlugins={onOpenPlugins && (() => { open(false); onOpenPlugins(); })} onCatalogChanged={onCatalogChanged} availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} trail={[...trail, label]} />
        : <p className="problem">Invalid inline workflow — fix or replace this box.</p>}
    </Dialog>}
  </>;
}

const nodeMime = 'application/x-inode-node';
const finishDraft = 'Finish or clear active edits first';
const outsideCanvas = target => target?.closest?.('#run-inputs') || target?.closest?.('.drop-picker');

function hasDraft(drafts, path, prefix, { except, invalidOnly = false } = {}) {
  if (!drafts || !path.length) return false;
  return Object.entries(drafts).some(([id, entry]) => {
    if (id === except || invalidOnly && !entry?.error) return false;
    // An inline workflow's draft ID starts with the path of the containing box.
    const local = prefix ? id.slice(prefix.length + 1) : id;
    if (prefix && !id.startsWith(prefix + ':') && !id.startsWith(prefix + '/')) return false;
    const draftPath = local.includes(':') ? parseHandle(local.split(/[/:]/)[0]) : entry.path;
    // Replacing a parent or a child would both overwrite an invalid draft.
    return path.every((part, i) => draftPath?.[i] === part)
      || invalidOnly && draftPath?.every((part, i) => path[i] === part);
  });
}

function hasOverlappingInvalidDraft(drafts, targetPath, draftPrefix) {
  return !!targetPath && hasDraft(drafts, targetPath, draftPrefix, { invalidOnly: true });
}

function AvailablePlugins({ entries, onAdd, collapsed = false }) {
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

export function NodeList({ catalog, onAdd, onOpen, opening, availablePlugins = [], onAddPlugin, onInspect, onRunNode, onCollapse }) {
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
        {!node.problem && <div className="node-actions">
          {onRunNode && <button type="button" className="quiet node-open" title={'Run ' + node.name} onClick={event => event?.currentTarget ? onRunNode(node.name, event.currentTarget) : onRunNode(node.name)}>Run</button>}
          {node.workflow && node.version && onOpen && <button type="button" className="quiet node-open" disabled={opening} onClick={() => onOpen(node.name)}>Open</button>}
          {node.workflow && !node.version && onInspect && <button type="button" className="quiet node-open" disabled={opening} onClick={() => onInspect(node.name)}>Inspect</button>}
        </div>}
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

function useFits(definition, path, revision, selfName = '') {
  const key = definition && path?.length ? handle(path) : '';
  const target = useMemo(() => key && parseHandle(key).map(String), [key]);
  const [reply, setReply] = useState(null);
  const receive = useCallback((result, error) => setReply({ definition, target, revision, selfName, result, error }), [definition, target, revision, selfName]);
  const fail = useCallback(error => { if (error) receive(undefined, error); }, [receive]);
  const operation = definition && target && op.fits;
  useReply(operation, [definition, target, selfName], receive, fail);
  if (!operation) return { state: 'idle' };
  if (reply?.definition !== definition || reply.target !== target || reply.revision !== revision || reply.selfName !== selfName) return { state: 'loading' };
  return { state: reply.error ? 'error' : 'ready', result: reply.result, error: reply.error };
}

function FitStatus({ fits }) {
  if (fits.state === 'loading') return <small role="status">Checking fitting nodes…</small>;
  if (fits.state === 'error') return <small role="alert" title={fits.error}>Could not check compatibility; showing all nodes.</small>;
}

const inlineWorkflow = () => ({ inputs: {}, steps: {}, outputs: {} });
const matching = (nodes, search) => {
  const query = search.trim().toLowerCase();
  return nodes.filter(node => [node.name, node.doc].some(text => text?.toLowerCase().includes(query)));
};

function CandidateLabel({ node }) {
  const hint = node.status === 'incompatible' ? node.reason : node.status === 'unchecked' ? 'Unchecked'
    : node.fill_inputs?.length ? 'Fill: ' + node.fill_inputs.join(', ') : node.status === 'needs_fill' ? 'Needs input' : node.status === 'ready' ? 'Ready' : '';
  return <><strong>{node.name}</strong>{hint && <span className="box-picker-hint" title={node.reason}>{hint}</span>}<small>{node.doc}</small></>;
}

function BoxPicker({ use, fits, catalog, ownerName, onChange, required, placeholder, availablePlugins, onAddPlugin }) {
  const [open, setOpen] = useState(false), [search, setSearch] = useState('');
  const [index, setIndex] = useState(0);
  const trigger = useRef(null), id = useId(), listId = id + '-list';
  const lastPointer = useRef({ x: null, y: null });
  const optionId = i => listId + '-' + i;
  const close = () => { setOpen(false); setSearch(''); };
  const choose = chosen => {
    close();
    if (typeof use !== 'string' || use !== chosen) onChange({ use: chosen });
    trigger.current?.focus();
  };
  const nodes = fits.state === 'loading' ? [] : matching(fits.result?.candidates ?? catalog.filter(node => !node.problem), search);
  const fitting = nodes.filter(node => node.status !== 'incompatible'), other = nodes.filter(node => node.status === 'incompatible');
  const items = fitting.map(node => ({ kind: 'node', node }));
  if ('inline workflow'.includes(search.trim().toLowerCase())) items.push({ kind: 'inline', name: 'Inline workflow' });
  const current = Math.min(index, items.length - 1);
  const pick = item => choose(item.kind === 'inline' ? inlineWorkflow() : item.node.name);
  useEffect(() => { lastPointer.current = { x: null, y: null }; }, [open]);
  useEffect(() => setIndex(0), [open, fits.result]);
  useEffect(() => {
    if (open && current >= 0) document.getElementById(optionId(current))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, current, search, fits.result]);
  const plugins = filterPlugins(availablePlugins, search.trim() || ownerName);
  return <div className="box-picker" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
    onKeyDown={event => {
      if (!open) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); close(); trigger.current?.focus(); return;
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) {
        event.preventDefault(); event.stopPropagation(); return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && event.target.closest?.('summary')) event.stopPropagation();
    }}>
    {required && <input className="sr-required" tabIndex={-1} aria-hidden="true" required value={use ? 'set' : ''} onChange={() => {}} />}
    <button ref={trigger} type="button" className="box-picker-trigger" aria-label="Node in box" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => open ? close() : setOpen(true)}>{use ? nodeName(use) : placeholder || 'Choose a node'}<span aria-hidden="true">▾</span></button>
    {open && <div className="box-picker-menu" id={id}>
      <input autoFocus role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={items.length ? optionId(current) : undefined}
        aria-label="Find a fitting node" placeholder="Find a fitting node…" value={search} onChange={event => { setSearch(event.target.value); setIndex(0); }}
        onKeyDown={event => {
          if (event.nativeEvent?.isComposing) { event.stopPropagation(); return; }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); event.stopPropagation();
            if (items.length) setIndex((current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
          }
          if (event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation();
            if (fits.state !== 'loading' && items.length && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) pick(items[current]);
          }
        }} />
      <FitStatus fits={fits} />
      {fits.state !== 'loading' && <h4 className="box-picker-group">{fits.result ? 'Fits here' : 'Nodes'}</h4>}
      <div role="listbox" id={listId}>
        {items.map((item, i) => <button key={item.kind + ':' + (item.node?.name ?? item.name)} type="button" className="box-picker-option"
          role="option" id={optionId(i)} tabIndex={-1} aria-selected={i === current} onClick={() => pick(item)}
          onPointerMove={event => {
            if (lastPointer.current.x === event.clientX && lastPointer.current.y === event.clientY) return;
            lastPointer.current = { x: event.clientX, y: event.clientY };
            setIndex(i);
          }}>
          {item.node ? <CandidateLabel node={item.node} /> : item.name}
        </button>)}
      </div>
      <AvailablePlugins entries={!plugins.length && !fitting.length && !search.trim() ? filterPlugins(availablePlugins, '') : plugins} onAdd={onAddPlugin} />
      {!!other.length && <details><summary className="box-picker-group">Other nodes ({other.length})</summary>
        {other.map(node => <div key={node.name} className="box-picker-option box-picker-incompatible"><CandidateLabel node={node} /></div>)}
      </details>}
    </div>}
    {required && !use && <small>Required</small>}
  </div>;
}

function FieldLabel({ label, port, actions }) {
  return <div className="field-label nodrag" tabIndex={actions ? 0 : undefined}><span title={String(label)}>{label}</span><small>{type(port)}{port.optional && ' · optional'}</small>{actions}</div>;
}

function linkedValue(value, workflow, onJumpReference) {
  const code = <code>{value}</code>;
  return onJumpReference && referenceTarget(value, workflow)
    ? <button type="button" className="quiet ref-link" title={'Jump to ' + value.slice(1)} onClick={() => onJumpReference(value)}>{code}</button>
    : code;
}

const fieldKinds = { text: ['Text', ''], num: ['Num', 0], bool: ['Bool', false], json: ['JSON', null] };
const inferKind = value => typeof value === 'number' ? 'num' : typeof value === 'boolean' ? 'bool' : typeof value === 'object' ? 'json' : 'text';

function convertField(value, kind) {
  if (kind === inferKind(value)) return value;
  if (kind === 'text' && value != null && typeof value !== 'object') return String(value);
  if (kind === 'num' && typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  if (kind === 'bool' && (value === 'true' || value === 'false')) return value === 'true';
  return fieldKinds[kind][1];
}

export function Field({ label, port = {}, value, onChange, catalog = [], path = [], socket, descriptions = {}, issues = [], references = true, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', propose, trail, children, item = false, placeholder, required = false, closed = false, linkedSummary, kvKind, refreshSockets, connectHere,
  workflow, onJumpReference, workflowDefinition, workflowName = '', fitsPath = path, ownerName = '', availablePlugins = [], onAddPlugin, onExpose, lockItem = false, canRemove }) {
  const shape = kind(port);
  const json = !['text', 'secret', 'number', 'bool', 'node', 'file'].includes(shape);
  const fallback = typeof port === 'object' && port !== null ? port.default : undefined;
  const openObject = shape === 'object' && !port.fields;
  const boxInputs = (at, use, values) => ({ ...nodeInputs(use, values, catalog), ...descriptions[JSON.stringify(at)]?.inputs });
  const shownValue = value !== undefined ? value : references && fallback !== undefined ? escapeLiteralFallback(fallback, port, path, boxInputs) : fallback;
  const editableObject = !closed && onChange && openObject && (shownValue === undefined ||
    shownValue !== null && typeof shownValue === 'object' && !Array.isArray(shownValue) && !fileValue(shownValue)
    && Object.keys(shownValue).every(key => key.trim() && !/[\r\n]/.test(key)));
  const structured = shape === 'object' && port.fields && (shownValue === undefined || shownValue !== null && typeof shownValue === 'object' && !Array.isArray(shownValue))
    || shape === 'list' && kind(port.item) !== 'any' && port.item && (shownValue === undefined || Array.isArray(shownValue));
  const controlKind = kvKind ? 'kv-' + kvKind : box(port) ? 'box' : structured ? 'structured' : shape === 'secret' ? 'secret' : json ? 'json' : shape === 'bool' ? 'bool' : shape === 'number' ? 'number' : shape === 'file' ? 'file' : 'text';
  const draftId = onDraftChange && path.length ? (draftPrefix ? draftPrefix + ':' : '') + handle(path) : '';
  const saved = !closed && draftId && drafts?.[draftId];
  const existing = saved && saved.shape === shape && saved.controlKind === controlKind ? saved : null;
  const [rawMode, setRawMode] = useState(!!existing);
  // Only JSON can commit a scalar whose editor differs from its inferred type.
  const [jsonRows, setJsonRows] = useState({});
  const [localDrafts, setLocalDrafts] = useState({});
  const [keyEdit, setKeyEdit] = useState(saved?.controlKind === 'kv-key' ? saved : null);
  const fieldsMode = editableObject && !rawMode;
  useEffect(() => { if (editableObject && socket) refreshSockets?.(); }, [fieldsMode, !!keyEdit]);
  const [draft, setDraft] = useState(existing?.text ?? '');
  const [error, setError] = useState(existing?.error || '');
  const [editing, setEditing] = useState(!!existing);
  const editingRef = useRef(!!existing);
  const draftShapeRef = useRef(shape);
  const draftControlRef = useRef(controlKind);
  const activeDraftRef = useRef(existing ? draftId : '');
  const hadDraftRef = useRef(!!existing);
  const draftTextRef = useRef(draft);
  const draftErrorRef = useRef(error);
  const draftPathRef = useRef(path);
  draftPathRef.current = path;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const keyRef = useRef(keyEdit);
  keyRef.current = keyEdit;
  useEffect(() => {
    if (!fieldsMode || !draftId) return;
    if (saved?.controlKind === 'kv-key' && saved.detached) onDraftChange(draftId, { ...saved, detached: false });
    return () => {
      if (keyRef.current) onDraftChangeRef.current?.(draftId, previous => previous && { ...previous, detached: true });
    };
  }, [fieldsMode, draftId]);
  useEffect(() => {
    if (drafts && draftId && keyEdit && !saved) setKeyEdit(null);
  }, [drafts]);
  const rootPath = draftPrefix ? parseHandle(draftPrefix.split('/')[0]) : path;
  const rootStep = rootPath[0] === 'steps' ? String(rootPath[1]) : '';
  const rootInput = rootPath[0] === 'inputs' ? String(rootPath[1]) : '';
  const rootOutput = rootPath[0] === 'outputs' ? String(rootPath[1]) : '';
  const [secrets, setSecrets] = useState([]), [newSecret, setNewSecret] = useState(false);
  const pickSecret = name => onChange(references && name.startsWith('=') ? '=' + name : name);
  const [dragging, setDragging] = useState(false);
  const fits = useFits((!closed || dragging) && onChange && box(port) && workflowDefinition, fitsPath, revision, workflowName);
  const slot = fits.result?.box;
  const control = useRef(null), listRef = useRef(null);
  const shown = references && typeof shownValue === 'string' && shownValue.startsWith('==') ? shownValue.slice(1) : shownValue;
  const text = closed || fieldsMode || shown === undefined || shape === 'file' && fileValue(shown) ? '' : json
    ? JSON.stringify(shape === 'object' || kvKind ? shownValue : shown, null, kvKind ? 0 : 2) : String(shown);
  const receiveSecrets = useCallback(list => setSecrets(list), [revision]);
  useReply(shape === 'secret' && onChange && !closed && op['secret list'], [], receiveSecrets, setError);
  useEffect(() => {
    if (existing) {
      control.current?.setCustomValidity(existing.error || '');
      if (existing.detached) onDraftChange(draftId, prev => prev ? { ...prev, detached: false } : null);
    }
    return () => {
      if (editingRef.current && activeDraftRef.current) {
        onDraftChangeRef.current?.(activeDraftRef.current, prev => prev ? { ...prev, detached: true } : null);
      }
    };
  }, []);
  useEffect(() => {
    if (hadDraftRef.current && activeDraftRef.current && drafts && !Object.hasOwn(drafts, activeDraftRef.current)) {
      hadDraftRef.current = false;
      activeDraftRef.current = '';
      editingRef.current = false;
      draftTextRef.current = '';
      draftErrorRef.current = '';
      setDraft(text); setEditing(false); setError(''); control.current?.setCustomValidity('');
    }
  }, [drafts, text]);
  useEffect(() => {
    if (editingRef.current) {
      if (draftShapeRef.current === shape && draftControlRef.current === controlKind) return;
      if (activeDraftRef.current) {
        const entry = { path: draftPathRef.current, text: draftTextRef.current, error: draftErrorRef.current, shape: draftShapeRef.current, controlKind: draftControlRef.current, rootStep, rootInput, rootOutput, detached: true };
        onDraftChangeRef.current?.(activeDraftRef.current, prev => prev ? { ...prev, detached: true } : entry);
      }
      editingRef.current = false;
      activeDraftRef.current = '';
      hadDraftRef.current = false;
    }
    draftShapeRef.current = shape;
    draftControlRef.current = controlKind;
    setDraft(text); setEditing(false); setError(''); control.current?.setCustomValidity('');
  }, [text, shape, controlKind]);
  const locked = fieldsMode
    ? !!keyEdit?.error || Object.values(localDrafts).some(entry => entry?.error) || hasOverlappingInvalidDraft(drafts, path, draftPrefix)
    : structured && shape === 'list' && hasDraft(drafts, path, draftPrefix);
  const clear = (value !== undefined || error) && <button type="button" className="quiet clear" aria-label={item ? 'Remove item' : undefined}
    disabled={lockItem || locked} title={lockItem || locked ? finishDraft : item ? 'Remove item' : 'Clear input'} onClick={() => {
    if (item && canRemove && !canRemove()) return;
    editingRef.current = false;
    if (activeDraftRef.current) { onDraftChangeRef.current?.(activeDraftRef.current, null); activeDraftRef.current = ''; }
    hadDraftRef.current = false; draftTextRef.current = ''; draftErrorRef.current = '';
    if (editableObject) setJsonRows({});
    setEditing(false); setError(''); control.current?.setCustomValidity(''); onChange(undefined);
  }}>{item ? <Icon name="close" /> : shape === 'list' ? 'Clear list' : 'Clear'}</button>;
  const drop = {
    onDragOver: event => {
      if (onChange && box(port) && event.dataTransfer.types.includes(nodeMime)) {
        event.preventDefault(); event.stopPropagation();
        if (closed) setDragging(true);
      }
    },
    onDragLeave: event => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false); },
    onDrop: event => {
      const use = event.dataTransfer.getData(nodeMime);
      if (!onChange || !box(port) || !use) return;
      event.preventDefault(); event.stopPropagation(); setDragging(false);
      const broken = catalog.find(node => node.name === use && node.problem);
      if (broken) { setError(broken.problem); return; }
      const candidate = fits.result?.candidates.find(node => node.name === use);
      if (fits.state === 'loading') { setError('Still checking compatibility. Try again.'); return; }
      if (fits.state === 'ready' && (!candidate || candidate.status === 'incompatible')) {
        setError(candidate?.reason || 'This node does not fit here.'); return;
      }
      setError('');
      if (use !== (typeof shownValue === 'string' ? shownValue : shownValue?.use)) onChange({ use });
    },
  };
  const actions = <div className="field-actions">{children}
    {editableObject && <span className="group-toggle" role="group" aria-label="Object editor">
      <button type="button" aria-pressed={!rawMode} disabled={!!error} onClick={() => setRawMode(false)}>Fields</button>
      <button type="button" aria-pressed={rawMode} disabled={!!locked} onClick={() => setRawMode(true)}>JSON</button>
    </span>}
    {shownValue === undefined && (shape === 'text' || fieldsMode && !keyEdit || structured && (shape === 'list' || !Object.keys(port.fields).length)) &&
      <button type="button" className="quiet" onClick={() => onChange(emptyValue(port))}>Use empty {shape}</button>}
    {clear}
  </div>;
  const tools = label === undefined && actions;
  const frame = field => label === undefined ? field : <div className="field-entry"><FieldLabel label={label} port={port} actions={actions} />{field}</div>;
  const socketHandle = socket?.(path, port, closed || !onChange || !fieldsMode && !structured && !box(port), { value, onChange });
  if (closed) return <div className={'field summary' + (linkedSummary || references && reference(shownValue) ? ' linked' : box(port) && value !== undefined ? ' is-box' : '')} {...drop}>
    {socketHandle}{linkedSummary || <Value value={onChange ? shown : value} port={port} compact references={references} />}
    {error && <span className="socket-message" role="alert">{error}</span>}
  </div>;
  if (references && reference(shownValue)) return frame(<div className={'field linked ' + (box(port) ? 'box' : '')} {...drop}>{socketHandle}{linkedValue(shownValue, workflow, onJumpReference)}{tools}{error && <small className="problem">{error}</small>}</div>);
  const child = (path, item, data, change, childSocket, props = {}) => <Field port={item} value={data} onChange={change} catalog={catalog}
    path={path} socket={childSocket} descriptions={descriptions} references={references} onOpen={onOpen} onSave={onSave} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} propose={propose} trail={trail}
    workflow={workflow} onJumpReference={onJumpReference} workflowDefinition={workflowDefinition} workflowName={workflowName} ownerName={ownerName} availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} onExpose={onExpose} refreshSockets={refreshSockets} connectHere={connectHere} {...props} />;
  if (box(port)) {
    const asStep = value => typeof value === 'string' ? { use: value } : value;
    const step = asStep(shownValue);
    const inline = step?.use && typeof step.use === 'object';
    const inlineValid = inline && validInlineWorkflow(step.use);
    const edit = (next, group) => onChange(current => set(asStep(current ?? shownValue), ['use'], next), group);
    const fields = childSocket => Object.entries(boxInputs(path, step.use, step.in)).map(([name, rawPort]) => {
      const input = [...path, 'in', name], port = rawPort || {};
      const current = step.in && typeof step.in === 'object' ? step.in[name] : undefined;
      const supplied = current === undefined && slot?.caller_inputs?.includes(name);
      return <div className="port" key={name} data-port={handle(input)}>
        {supplied && <small className="caller-supplied">{ownerName ? 'Supplied by ' + ownerName : 'Supplied when called'}</small>}
        {child(input, port, current, (next, group) => onChange(current => set(asStep(current ?? shownValue), ['in', name], next), group), childSocket, {
          fitsPath: fitsPath && [...fitsPath, 'in', name],
          label: name, ownerName: nodeName(step.use), placeholder: supplied ? 'Supplied when called' : undefined,
          children: !supplied && onExpose?.(input, port, current),
        })}
      </div>;
    });
    return frame(<div className="box nodrag" {...drop}>
      {socketHandle}<div className="box-title">Box</div>
      <BoxPicker use={step?.use} fits={fits} catalog={catalog} ownerName={ownerName} required={required} placeholder={placeholder}
        onChange={onChange} availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} />
      {slot?.fill_inputs?.length > 0 && <small className="box-picker-hint">Fill: {slot.fill_inputs.join(', ')}</small>}
      {!step?.use && slot?.accepts_zero && <small>Can call a node with no open inputs.</small>}
      {step?.use && (!inline || inlineValid) && <div className="box-inputs">{fields(socket)}</div>}
      {inline && <InlineEditor workflow={step.use} workflowName={workflowName} availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} catalog={catalog} onEdit={edit} onOpen={onOpen} onSave={onSave} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={(draftPrefix ? draftPrefix + '/' : '') + handle(path)} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} onUse={name => propose(current => ({ workflow: set(current, [...path, 'use'], name) }))} trail={trail} label={[path[1], path.at(-1)].filter(Boolean).join(' · ') || 'Box'}>
          {issues.length > 0 && <div className="report"><Messages items={issues} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} /></div>}
          {inlineValid && Object.keys(step.use.inputs || {}).length > 0 && <details className="box-captures"><summary>Box inputs</summary>{fields()}</details>}
      </InlineEditor>}
      {tools}
      {error && <p className="problem">{error}</p>}
    </div>);
  }
  if (structured) {
    const list = shape === 'list';
    const values = shownValue || (list ? [] : {});
    const entries = list ? values.map((_, i) => [i, port.item]) : Object.entries(port.fields);
    const canReindex = (committing, id) => {
      // On blur the committing control still has its draft marker until React renders.
      const fields = listRef.current?.querySelectorAll(':invalid, [data-draft="true"]') ?? [];
      const draft = Array.from(fields).find(field => field !== committing);
      draft?.reportValidity?.();
      return !draft && !(id ? hasDraft(drafts, path, draftPrefix, { except: id }) : locked);
    };
    return frame(<div className="field-fields nodrag" ref={list ? listRef : undefined}>{socketHandle}
      {shownValue === undefined && placeholder && <small>{placeholder}</small>}
      {entries.map(([name, item]) => <div className={'field-row ' + (list ? 'list-item' : '')} key={name}>
      {child([...path, String(name)], item, values[name], (next, group) => onChange(current => set(current ?? values, [name], next), group), socket, {
        fitsPath: fitsPath && [...fitsPath, String(name)],
        label: list ? undefined : name, item: list, lockItem: locked, canRemove: canReindex, children: list && <>
        <button type="button" aria-label="Move item up" title={locked ? finishDraft : 'Move item up'} disabled={locked || name === 0} onClick={() => canReindex() && onChange(current => move(current ?? values, name, name - 1))}><Icon name="up" /></button>
        <button type="button" aria-label="Move item down" title={locked ? finishDraft : 'Move item down'} disabled={locked || name === values.length - 1} onClick={() => canReindex() && onChange(current => move(current ?? values, name, name + 1))}><Icon name="down" /></button>
      </> })}
    </div>)}
      {list && <button type="button" className="quiet" onClick={() => onChange(current => [...(current ?? values), emptyValue(port.item)])} title="Add item"><Icon name="add" />Add item</button>}
      {tools}
    </div>);
  }
  const read = text => shape === 'file' ? fileInput(text) : json ? text === '' ? undefined : JSON.parse(text) : shape === 'number' ? text === '' ? undefined : Number(text)
    : references && text.startsWith('=') ? '=' + text : text;
  const validate = text => {
    try {
      if (kvKind === 'num' && (!text.trim() || !Number.isFinite(Number(text)))) throw new Error('Enter a number.');
      if (kvKind === 'json' && !text.trim()) throw new Error('Enter a JSON value.');
      read(text); setError('');
      return '';
    } catch (error) { setError(error.message); return error.message; }
  };
  const entry = {
    ref: control, required, value: editing ? draft : text, 'data-draft': editing && draft !== text,
    onFocus: () => { if (!editing) setDraft(text); },
    onChange: event => {
      const nextText = event.target.value;
      const nextErr = validate(nextText);
      editingRef.current = true;
      draftShapeRef.current = shape;
      draftControlRef.current = controlKind;
      draftTextRef.current = nextText;
      draftErrorRef.current = nextErr;
      if (draftId) {
        activeDraftRef.current = draftId;
        hadDraftRef.current = true;
        onDraftChange(draftId, { path: draftPathRef.current, text: nextText, error: nextErr, shape, controlKind, rootStep, rootInput, rootOutput, detached: false });
      }
      setDraft(nextText); setEditing(true); event.target.setCustomValidity(nextErr);
    },
    onBlur: event => {
      if (!editingRef.current) return;
      const nextText = event.target.value;
      const nextErr = validate(nextText);
      event.target.setCustomValidity(nextErr);
      editingRef.current = !!nextErr;
      draftTextRef.current = nextText;
      draftErrorRef.current = nextErr;
      setEditing(!!nextErr);
      if (draftId) {
        if (nextErr) {
          activeDraftRef.current = draftId;
          hadDraftRef.current = true;
          onDraftChange(draftId, { path: draftPathRef.current, text: nextText, error: nextErr, shape, controlKind, rootStep, rootInput, rootOutput, detached: false });
        } else {
          activeDraftRef.current = '';
          hadDraftRef.current = false;
          onDraftChange(draftId, null);
        }
      }
      if (!nextErr) {
        const value = read(nextText);
        if (item && value === undefined && canRemove && !canRemove(event.target, draftId)) return;
        if (JSON.stringify(value) !== JSON.stringify(shownValue)) {
          if (editableObject) setJsonRows({});
          onChange(value);
        }
      }
    },
    onKeyDown: event => {
      if (!json && event.key === 'Enter' && event.currentTarget.tagName !== 'TEXTAREA' && event.currentTarget.form?.id !== 'run-inputs') event.currentTarget.blur();
    },
  };
  if (kvKind) {
    const label = 'Value for ' + path.at(-1);
    return <>
      {kvKind === 'bool' ? <select aria-label={label} value={String(value)} onChange={event => onChange(event.target.value === 'true')}>
        <option value="true">true</option><option value="false">false</option>
      </select> : kvKind === 'text' && /[\r\n]/.test(value) ? <textarea {...entry} aria-label={label} rows={2} />
        : <input {...entry} aria-label={label} type={kvKind === 'num' ? 'number' : 'text'} step={kvKind === 'num' ? 'any' : undefined}
        className={kvKind === 'json' ? 'kv-json' : undefined} spellCheck={false} />}
      {error && <small className="problem">{error}</small>}
    </>;
  }
  const jsonEditor = json && (!fieldsMode || references) && <textarea {...entry} aria-label="JSON value" placeholder={placeholder} spellCheck="false" hidden={fieldsMode} disabled={fieldsMode} />;
  if (fieldsMode) {
    const values = shownValue ?? {};
    const editKey = (from, text, error = '') => {
      const next = { from, text, error, path, shape, controlKind: 'kv-key', rootStep, rootInput, rootOutput, detached: false };
      setKeyEdit(next);
      if (draftId) onDraftChange(draftId, next);
    };
    const finishKey = input => {
      input.setCustomValidity('');
      setKeyEdit(null);
      if (draftId) onDraftChange(draftId, null);
    };
    const keyInput = from => {
      const active = keyEdit?.from === from;
      const validateKey = input => {
        const key = input.value;
        const message = !key.trim() ? 'Enter a field name.' : key !== from && Object.hasOwn(values, key) ? 'Field already exists.' : '';
        input.setCustomValidity(message);
        return message;
      };
      const commit = input => {
        if (!active) return;
        const key = input.value, message = validateKey(input);
        if (message) return editKey(from, key, message);
        finishKey(input);
        if (key === from) return;
        if (from === null) {
          onChange(current => set(current ?? values, [key], ''));
          setJsonRows(previous => set(previous, [key], undefined));
        } else {
          onChange(current => renameObjectKey(current ?? values, from, key));
          setJsonRows(previous => renameObjectKey(previous, from, key));
        }
      };
      return <input className="kv-key" aria-label={from === null ? 'New field name' : 'Field name ' + from}
        value={active ? keyEdit.text : from} placeholder="Field name" autoFocus={from === null} required
        disabled={!active && !!locked} data-draft={active} ref={input => { input?.setCustomValidity(active ? keyEdit.error : ''); }}
        onChange={event => editKey(from, event.target.value, validateKey(event.target))} onBlur={event => commit(event.target)}
        onKeyDown={event => {
          if (event.nativeEvent?.isComposing || !['Escape', 'Enter'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          if (event.key === 'Escape') finishKey(event.currentTarget);
          else commit(event.currentTarget);
        }} />;
    };
    const localChange = (id, next) => setLocalDrafts(previous => set(previous, [id], typeof next === 'function' ? next(previous[id]) ?? undefined : next ?? undefined));
    return frame(<div className="kv-editor field-fields nodrag">{socketHandle}
      {Object.entries(values).map(([key, v]) => {
        const at = [...path, key], wired = references && reference(v);
        const id = (draftPrefix ? draftPrefix + ':' : '') + handle(at);
        const savedKind = (drafts || localDrafts)[id]?.controlKind?.split('kv-')[1];
        const asJson = Object.hasOwn(jsonRows, key) && Object.is(jsonRows[key], v);
        const mode = Object.hasOwn(fieldKinds, savedKind) ? savedKind : asJson ? 'json' : inferKind(v);
        const change = next => onChange(current => set(current ?? values, [key], next));
        const reset = kind => {
          setJsonRows(previous => set(previous, [key], undefined));
          change(kind ? current => wired ? '' : convertField(current, kind) : undefined);
        };
        return <div className="kv-row" key={key} data-port={handle(at)}>
          {socket?.(at, {}, true, { value: v, onChange: change })}
          {keyInput(key)}
          {wired ? <div className="kv-value field linked">{linkedValue(v, workflow, onJumpReference)}
            <button type="button" className="quiet clear" disabled={!!locked} onClick={() => reset('text')}>Clear</button>
          </div> : <div className="kv-value">
            {child(at, { kind: mode === 'num' ? 'number' : mode }, v, next => {
              if (mode === 'json') setJsonRows(previous => set(previous, [key], inferKind(next) === 'json' ? undefined : next));
              change(next);
            }, undefined, {
              kvKind: mode, drafts: onDraftChange ? drafts : localDrafts, onDraftChange: onDraftChange || localChange,
            })}
            <select className="kv-kind" aria-label={'Type for ' + key} value={mode} disabled={!!locked} onChange={event => reset(event.target.value)}>
              {Object.entries(fieldKinds).map(([kind, [label]]) => <option key={kind} value={kind}>{label}</option>)}
            </select>
          </div>}
          <button type="button" className="quiet" aria-label={'Remove field ' + key} disabled={!!locked} onClick={() => reset(undefined)}>×</button>
          {keyEdit?.from === key && keyEdit.error && <small className="problem">{keyEdit.error}</small>}
          {references && !keyEdit?.error && connectHere?.(at)}
        </div>;
      })}
      {keyEdit?.from === null ? <div className="kv-row">{keyInput(null)}{keyEdit.error && <small className="problem">{keyEdit.error}</small>}</div>
        : <button type="button" className="quiet kv-add" disabled={!!locked} onClick={() => editKey(null, '')}>+ Add field</button>}
      {required && shownValue === undefined && <input className="sr-required" tabIndex={-1} aria-hidden="true" required value="" onChange={() => {}}
        style={{ position: 'absolute', opacity: 0, pointerEvents: 'none' }} />}
      {jsonEditor}
      {tools}
    </div>);
  }
  return frame(<div className="field nodrag">{socketHandle}
    {shape === 'file' && fileValue(shown) && <small>{fileLabel(shown)}</small>}
    {shape === 'secret' ? <><select aria-label="Secret name" required={required} value={shown ?? ''} disabled={!onChange} onChange={event => pickSecret(event.target.value)}>
      <option value="" disabled>{placeholder || 'Choose a secret'}</option>
      {[...new Set([...(shown ? [shown] : []), ...secrets])].map(name => <option key={name}>{name}</option>)}
    </select><div className="secret-actions">
      {onChange && <button type="button" className="quiet" onClick={() => setNewSecret(true)}>+ New secret…</button>}
      {onManageSecrets && <button type="button" className="quiet manage-secrets" onClick={() => onManageSecrets()}>Manage secrets</button>}
    </div>
    {newSecret && <NewSecretDialog existingNames={secrets} onClose={() => setNewSecret(false)} onCreated={name => {
      setSecrets(names => names.includes(name) ? names : [...names, name]); pickSecret(name);
    }} />}</> : json ? jsonEditor :
      shape === 'bool' ? <select aria-label="bool value" required={required} value={shown === undefined ? '' : String(shown)}
        onChange={event => onChange(event.target.value === 'true')}><option value="" disabled>{placeholder || 'Choose true or false'}</option><option value="true">True</option><option value="false">False</option></select> :
      <input {...entry} aria-label={shape + ' value'} type={shape === 'number' ? 'number' : 'text'} step={shape === 'number' ? 'any' : undefined}
        placeholder={placeholder || (shape === 'file' ? fileValue(shown) ? 'Replace with a path' : 'Path on this machine' : fallback === undefined ? 'Not filled' : String(fallback))} />}
    {value === undefined && fallback !== undefined && <small>Default</small>}
    {tools}{error && <p className="problem">{error}</p>}
  </div>);
}

export function Messages({ items, onSecrets, onPlugins }) {
  return items.map((problem, i) => <p className="problem" key={i}>{problem.input && <strong>{problem.input}: </strong>}{problem.message}<DiagnosticAction message={problem.message} onSecrets={onSecrets} onPlugins={onPlugins} /></p>);
}

function TypePicker({ value, onChange }) {
  const [custom, setCustom] = useState(false);
  const other = custom || !INPUT_TYPE_PRESETS.includes(value);
  return <div className="type-picker nodrag">
    <label>Type<select aria-label="Input type" value={other ? '' : value} onChange={event => {
      const next = event.target.value;
      setCustom(!next);
      if (next) onChange(next);
    }}>
      {INPUT_TYPE_PRESETS.map(name => <option key={name}>{name}</option>)}<option value="">Custom…</option>
    </select></label>
    {other && <Named label="Custom input type" name={value} onChange={onChange} />}
  </div>;
}

const requiredOutput = <input className="sr-required" data-unwired="" tabIndex={-1} aria-hidden="true" required value="" onChange={() => {}}
  style={{ position: 'absolute', opacity: 0, pointerEvents: 'none' }} />;

function OutputPicker({ value, unwired, onChange, sources, path, socket, fieldProps }) {
  if (reference(value)) return <div className="field linked nodrag">{socket?.(path)}{linkedValue(value, fieldProps.workflow, fieldProps.onJumpReference)}
    <button type="button" className="quiet clear" onClick={() => onChange(undefined)}>Clear</button></div>;
  if (unwired || value === undefined) return <div className="field output-picker nodrag">{socket?.(path)}{requiredOutput}
    <select aria-label="Connect step output" value="" onChange={event => onChange(event.target.value)}>
      <option value="" disabled>Connect step output…</option>
      {sources.map(source => <option key={source.value} value={source.value}>{source.label} · {source.type}</option>)}
    </select>
    <small>or drag a line to the dot</small>
    <button type="button" className="quiet" onClick={() => onChange('')}>Write value</button>
  </div>;
  return <Field {...fieldProps} label="Value" port="any" path={path} socket={socket} value={value} onChange={onChange} />;
}

function sourceTag(from, allSources) {
  return <span className="source-tag" title={'=' + from.join('.')}>← {shortSource(from, allSources)}</span>;
}

function BoundaryPorts({ id, data, open, inspector, fieldProps, click, target, source, at, connectHere, addPort, cards }) {
  const { kind, cardId, primary, ports, workflow, workflowDefinition, workflowName, catalog, report, record, edit, fresh, choose, onManageSecrets, onOpenPlugins } = data;
  const input = kind === 'inputs', title = input ? 'Inputs' : 'Outputs';
  const sources = open && !input ? workflowOutputSources(workflow, catalog, report) : [];
  const outRefs = !open && !input ? report.references.filter(ref => ref.path[0] === 'outputs' && ref.path.length === 2) : [];
  const allOutSources = outRefs.map(ref => ref.from);
  const outDirectByKey = new Map(outRefs.map(ref => [String(ref.path[1]), ref]));
  const resolved = record ? record[kind] : !open && (input ? data.liveInputs : data.liveOutputs);
  const create = (names = []) => {
    const { card } = addBoundaryCard(workflow, kind, undefined, names);
    if (choose({ ids: [card.nodeId], field: 'title' })) edit(current => addBoundaryCard(current, kind, undefined, names).workflow);
  };
  return <div className={inspector ? 'inspector-section' : input ? undefined : 'outputs'}>
    {open && <div className="card-controls nodrag">
      <button type="button" onClick={() => create()}>+ New {title} card</button>
      {!primary && <button type="button" onClick={event => { event.stopPropagation(); data.remove(); }}>
        {Object.keys(ports).length ? 'Move to ' + (cards[0]?.title || title) : 'Remove card'}
      </button>}
    </div>}
    {Object.entries(ports).flatMap(([key, port]) => {
      const path = input ? ['inputs', key, 'default'] : ['outputs', key];
      const change = (next, group) => edit(current => set(current, [kind, key], next), group);
      const hasResolved = resolved && Object.hasOwn(resolved, key);
      const value = record || hasResolved ? resolved?.[key] : input ? workflow.inputs?.[key]?.default : port;
      const direct = outDirectByKey.get(key);
      const outPort = !input && workflowDescription(report)?.outputs?.[key];
      return [
        <div className={'port ' + (inspector ? 'inspector-port ' : '') + (input ? 'output' : '')} key={key}
          title={input && record?.source?.inputs[key] ? 'Copied from =' + record.source.inputs[key].join('.') : undefined}
          data-type={outPort?.kind} onClickCapture={click(path)}>
          {open ? <>
            <div className="row" data-port-name={key}><Named name={key} names={Object.keys(workflow[kind])} onChange={fresh && (next => {
              if (next === key || !choose({ ids: [id] })) return;
              if (!input && data.unwiredOutputs.has(key)) data.markUnwired(next, true);
              edit(current => rename(current, kind, { [key]: next }, report));
            })} />
            <button type="button" className="nodrag" aria-label={'Delete ' + (input ? 'input ' : 'output ') + key} title="Delete port"
              onClick={() => edit(current => deleteBoundaryPort(current, kind, key))}><Icon name="delete" /></button></div>
            {cards.length > 1 && <label>Card<select className="nodrag" aria-label="Card group" value={cardId} onChange={event => {
              const to = event.target.value;
              if (event.target.selectedIndex === cards.length) create([key]);
              else edit(current => movePortToCard(current, kind, key, to));
            }}>
              {cards.map(card => <option key={card.nodeId} value={card.cardId}>{card.title}{cards.some(other => other !== card && other.title === card.title) && !card.primary ? ' · ' + card.cardId : ''}</option>)}
              <option>+ New {title} card</option>
            </select></label>}
            {input && <TypePicker value={type(port)} onChange={next => change(declaration =>
              typeof declaration === 'object' ? { ...declaration, type: next } : next)} />}
          </> : <span>{key}</span>}
          {input && source?.(['inputs', key], port)}
          <div className="field-slot" data-port={handle(path)}>
            {input ? <Field {...fieldProps} label="Default" closed={!open} port={port} value={value} path={path} references={false}
              workflowDefinition={workflowDefinition} workflowName={workflowName} fitsPath={['in', key]}
              onChange={edit && ((next, group) => change(declaration => next === undefined ? { type: type(declaration) }
                : { type: type(declaration), default: set(declaration?.default, [], next) }, group))} />
            : open ? <OutputPicker path={path} value={value} sources={sources} unwired={data.unwiredOutputs.has(key)}
              onChange={next => { data.markUnwired(key, next === undefined); change(next === undefined ? '' : next); }}
              socket={target} fieldProps={fieldProps} />
            : <>{target?.(path)}{direct ? <div className="field summary linked">
                {sourceTag(direct.from, allOutSources)}{hasResolved && <Value value={value} port={outPort} compact />}
              </div> : edit && port === '' && data.unwiredOutputs.has(key) ? !data.active && requiredOutput
                : <Value value={value} port={outPort} compact references={!hasResolved && !record} />}</>}
          </div>
          {open && !input && connectHere(path)}
          {open && <Messages items={at(input ? key : 'outputs.' + key)} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
        </div>,
        ...(input ? objectFields(port).map(([sub, subPort]) => <div className="port output sub-port" key={key + '.' + sub} title={type(subPort)} onClickCapture={click(path)}>
          {open ? <FieldLabel label={sub} port={subPort} /> : <span>{sub}</span>}{source?.(['inputs', key, sub], subPort)}
        </div>) : []),
      ];
    })}
    {open && <button type="button" className="add-port nodrag" onClick={addPort}>+ Add {input ? 'input' : 'output'}</button>}
  </div>;
}

function Step({ id, data, width, height, inspector = false, children }) {
  const { kind, name, step, info, ports, inputs, outputs, record, stepResult, workflow, catalog, edit, report, scope, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision, drafts, onDraftChange, draftPrefix, onRunPart, runningPart, trail, notice, propose, pendingSource, wire, active, focus, focusKey, choose, remove, ensureVisible, fresh, availablePlugins, onAddPlugin, workflowDefinition, toggle, exposePort, dragSocket } = data;
  const open = inspector || data.open;
  const noteVisit = useRef({});
  const stepDoc = docText(step).trim(), nodeDoc = docText(info) || docText(step?.use);
  const stepRefs = step && !open ? report.references.filter(ref => ref.path[0] === 'steps' && String(ref.path[1]) === name && ref.path[2] === 'in') : [];
  const directByKey = new Map(stepRefs.filter(ref => ref.path.length === 4).map(ref => [String(ref.path[3]), ref]));
  const allSources = stepRefs.map(ref => ref.from);
  const card = useRef(null), update = useUpdateNodeInternals();
  useEffect(() => { if (!inspector) update(id); }, [id, workflow, record, report, open, update, inspector]);
  // Reveal the selected card, including a new step, without changing zoom.
  useLayoutEffect(() => {
    if (active && !inspector) ensureVisible(card.current.querySelector(':focus') || card.current);
  }, [active, focusKey, width, height, ensureVisible, inspector]);
  const consumed = useRef(null);
  useEffect(() => {
    if (!active || consumed.current === focusKey || data.runInputsOpen) return;
    if (!focus) {
      consumed.current = focusKey;
      if (inspector && document.activeElement === document.body) card.current.focus({ preventScroll: true });
      return;
    }
    if (focus === 'name' ? inspector : !open || inspector === data.open) {
      consumed.current = focusKey;
      return;
    }
    const naming = focus === 'name' || focus === 'title' || Array.isArray(focus) && focus[0] === 'port-name';
    let slot;
    if (!naming && Array.isArray(focus)) {
      for (let len = focus.length; len >= 2 && !slot; len--) slot = card.current.querySelector('[data-port=' + JSON.stringify(handle(focus.slice(0, len))) + ']');
    }
    const control = focus === 'name' ? card.current.querySelector('[aria-label="Step name"]')
      : focus === 'title' ? card.current.querySelector('[aria-label="Card title"]')
      : naming ? card.current.querySelector('[data-port-name=' + JSON.stringify(focus[1]) + '] input')
      : slot?.querySelector('.box-picker-trigger, input:not(.sr-required):not(.kv-key), textarea:not([hidden]), select:not(.kv-kind), .kv-add') || slot?.querySelector('button, .field-label');
    if (!control || control.disabled) return;
    consumed.current = focusKey;
    control.focus({ preventScroll: !inspector });
    if (naming) control.select();
    if (!inspector) ensureVisible(control);
  }, [id, active, open, data.open, data.runInputsOpen, focus, focusKey, fresh, ensureVisible, inspector]);
  const where = step ? scope + '/' + name : scope;
  const at = input => edit ? problems(report, where, input) : [];
  const message = path => notice?.path === handle(path) && <span className="socket-message" role="alert">{notice.message}</span>;
  const hiddenTarget = path => <Handle key={handle(path)} type="target" position={Position.Left} id={handle(path)} isConnectable={false} style={{ visibility: 'hidden' }} />;
  const nestedPaths = path => report.references.filter(ref => ref.path.length > path.length && path.every((part, i) => ref.path[i] === part)).map(ref => ref.path);
  const invalidTarget = path => hasOverlappingInvalidDraft(drafts, path, draftPrefix);
  const target = inspector ? undefined : (path, port, flat = true, field, hiddenPaths) => {
    const blocked = invalidTarget(path);
    const enabled = !!edit && !notice?.checking && !blocked && !(pendingSource && path[2] === 'after');
    return <>
      <Handle type="target" position={Position.Left} data-type={port?.kind} id={handle(path)} isConnectable={enabled}
        title={blocked ? finishDraft : edit ? 'Connect an output here, or drop a line on empty canvas to add a step' : undefined}
        onPointerDownCapture={() => { if (enabled) dragSocket.current = { id: handle(path), port, ...field }; }}
        onClickCapture={event => { if (enabled && pendingSource) { event.stopPropagation(); wire(pendingSource, path); } }} />
      {/* At equal distance the nearest-handle search takes the first socket in document order. */}
      {flat && (hiddenPaths ?? nestedPaths(path)).map(hiddenTarget)}
      {message(path)}
    </>;
  };
  const source = inspector ? undefined : (path, port) => <><Handle type="source" position={Position.Right} data-type={port?.kind} id={handle(path)} title={edit ? 'Connect this output to an input, or drop a line on empty canvas to add a step' : undefined} isConnectable={!!edit && !notice?.checking && !pendingSource} />{message(path)}</>;
  const click = path => event => { if (edit && !open && !event.shiftKey && !event.target.closest('.react-flow__handle')) { event.stopPropagation(); choose({ ids: [id], field: path }); } };
  const connectHere = path => pendingSource && <button type="button" className="quiet connect-pending" disabled={notice?.checking || invalidTarget(path)}
    title={'Connect =' + pendingSource.join('.')} onClick={() => wire(pendingSource, path)}>Connect here</button>;
  const fieldProps = { workflow, onJumpReference: data.onJumpReference, catalog, descriptions: report.nodes, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision, drafts, onDraftChange, draftPrefix, propose, trail, availablePlugins, onAddPlugin, workflowName: data.workflowName, refreshSockets: () => update(id), connectHere: inspector && pendingSource ? connectHere : undefined };
  const issues = step ? at() : Object.keys(ports).flatMap(key => at(kind === 'inputs' ? key : 'outputs.' + key));
  const ordered = step?.after?.length || Object.values(workflow.steps || {}).some(other => Array.isArray(other?.after) && other.after.includes(name));
  const title = step ? name : data.title;
  const cards = open && !step ? boundaryCards(workflow, kind) : [];
  const count = step ? 0 : Object.keys(ports).length;
  const emptyBoundary = !step && !open && !count;
  const canRemoveCard = open && !step && (!data.primary || !count && cards.length > 1);
  const removeTitle = !canRemoveCard ? '' : data.primary ? 'Promote ' + cards[1].title
    : count ? 'Move ' + count + (count === 1 ? ' port' : ' ports') + ' to ' + cards[0].title : 'Remove empty card';
  const addLabel = kind === 'inputs' ? 'Add input' : 'Add output';
  const addPort = () => {
    const key = unique(workflow[kind], 'value');
    if (!choose({ ids: [id], field: ['port-name', key] })) return;
    if (kind === 'outputs') data.markUnwired(key, true);
    edit(current => {
      const next = set(current, [kind, key], kind === 'inputs' ? 'text' : '');
      return data.primary ? next : movePortToCard(next, kind, key, data.cardId);
    });
  };
  const shownRecord = record || stepResult;
  const problem = shownRecord?.error || at('use').map(problem => problem.message).join('\n');
  const toggleLabel = data.open ? 'Collapse on canvas' : 'Expand on canvas';
  const ask = (path, port, value) => <button type="button" className="quiet expose" disabled={notice?.checking}
    onClick={() => exposePort({ type: 'target', path, port, value })}>Ask for this when run</button>;
  const Container = inspector ? 'aside' : 'article';
  const Section = inspector ? 'section' : 'div';
  return <Container ref={card} inert={inspector && data.runInputsOpen || undefined} tabIndex={-1} title={problem || undefined} data-id={inspector ? id : undefined} data-after={!!ordered} data-state={shownRecord?.state}
    className={inspector ? 'inspector editor-inspector' : 'step ' + (open ? 'open ' : 'closed ') + (step && shownRecord?.state || '') + (issues.length ? ' has-problem' : '') + (emptyBoundary ? ' empty-boundary' : '') + (data.inRunScope ? ' in-run-scope' : '')}>
    <header className={inspector ? 'inspector-head' : undefined}>
      {step && (inspector || focus === 'name') ?
        <Named label="Step name" name={name} names={Object.keys(workflow.steps)} onChange={edit && fresh && (next => {
          if (next !== name) data.renameStep(name, next);
          else if (!inspector) choose({ ids: [id] });
        })} /> : open && !step ?
        <Named label="Card title" name={title} onChange={next => { if (next !== title) edit(current => renameBoundaryCard(current, kind, data.cardId, next)); }} />
        : <strong title={problem || (edit && step ? tip('rename', name + ' · double-click to rename') : title)} onDoubleClick={() => edit && step && choose({ ids: [id], field: 'name' })}>{title}</strong>}
      {emptyBoundary && edit && <button type="button" className="quiet nodrag add-boundary-port" aria-label={addLabel} title={addLabel}
        onClick={event => { event.stopPropagation(); addPort(); }}>+</button>}
      {open && step && onRunPart && <button type="button" className={(inspector ? 'primary' : 'quiet') + ' nodrag run-part'} disabled={runningPart} title={data.runPartTitle || 'Run workflow up to this step'}
        onMouseEnter={() => data.onRunHover(name)} onMouseLeave={() => data.onRunHover('')} onFocus={() => data.onRunHover(name)} onBlur={() => data.onRunHover('')}
        onClick={event => { event.stopPropagation(); data.onRunHover(''); const invoker = event.currentTarget; press(() => invoker ? onRunPart(name, invoker) : onRunPart(name)); }}>Run to here</button>}
      {edit && (active || data.open) && <button type="button" className="quiet nodrag expand-card" title={toggleLabel} aria-label={toggleLabel} aria-pressed={data.open}
        onClick={event => { event.stopPropagation(); toggle(); }}>{inspector ? toggleLabel : data.open ? '↙' : '↗'}</button>}
      {open && (step || canRemoveCard) && <button type="button" className="quiet nodrag" aria-label={step ? 'Delete step' : 'Remove ' + title + ' card'}
        title={step ? tip('delete', 'Delete step') : removeTitle} onClick={event => { event.stopPropagation(); remove(); }}><Icon name="delete" /></button>}
      {inspector && <button type="button" className="quiet close" aria-label="Close" title={tip('close', 'Close')} onClick={() => choose({})}><Icon name="close" /></button>}
      {step && shownRecord && !inspector && <span className="step-status"><span className={'state ' + shownRecord.state}>{shownRecord.state}</span>{record && <Duration record={shownRecord} />}</span>}
      {inspector && data.scopePreview && <small className="run-scope-hint">{data.scopePreview.steps.size} {data.scopePreview.steps.size === 1 ? 'step' : 'steps'}
        {data.scopePreview.inputs.length ? ' · ' + data.scopePreview.inputs.length + (data.scopePreview.inputs.length === 1 ? ' input' : ' inputs') : ''}</small>}
    </header>
    <div className={inspector ? undefined : 'step-body'}>
    {step ? <>
      <div className={inspector ? 'inspector-node' : 'node-name'} title={nodeDoc || nodeName(step.use)}><span>{nodeName(step.use)}</span>
        {!inspector && !stepDoc && nodeDoc && <span className="node-name-doc">· {nodeDoc}</span>}
        {!inspector && <><span className="after-source" title={edit ? 'Connect to after' : undefined}>{source([name])}</span>
        <span className="after-target" title={edit ? 'Run after another step' : undefined}>{target(['steps', name, 'after'])}</span></>}</div>
      {open && edit && <input className="step-note-input nodrag" aria-label="Step note" placeholder="Add a note…" value={docText(step)}
        onFocus={() => { noteVisit.current = {}; }} onChange={event => {
          const doc = event.target.value;
          edit(current => set(current, ['steps', name, 'doc'], doc.trim() ? doc : undefined), noteVisit.current);
        }} onBlur={() => {
          if (docText(step) !== stepDoc) edit(current => set(current, ['steps', name, 'doc'], stepDoc || undefined), noteVisit.current);
          data.flushCheck();
        }} />}
      {!open && stepDoc && <div className="step-note" title={stepDoc}>{stepDoc}</div>}
      {inspector && children}
      {open && <><p className="node-doc">{nodeDoc}</p><Messages items={at('use')} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} /></>}
      {open && typeof step.use === 'object' && <InlineEditor {...fieldProps} workflow={step.use} onEdit={(next, group) => edit(current => set(current, ['steps', name, 'use'], next), group)} draftPrefix={(draftPrefix ? draftPrefix + '/' : '') + handle(['steps', name])} onUse={next => propose(current => ({ workflow: set(current, ['steps', name, 'use'], next) }))} label={name} />}
      <Section className={inspector ? 'inspector-section' : undefined}>
        {inspector && <h4>Inputs</h4>}
        {Object.entries(inputs).map(([key, port]) => {
          const path = ['steps', name, 'in', key], value = record ? record.inputs?.[key] : step.in?.[key];
          const direct = directByKey.get(key);
          const resolved = direct && shownRecord?.inputs && Object.hasOwn(shownRecord.inputs, key);
          const sub = open ? undefined : data.subInputs?.[key];
          const grouped = sub?.items?.length > 0;
          const socket = grouped ? (...args) => target(...args, sub.overflowPaths) : target;
          const wiredKeys = grouped && new Set([...sub.items.map(item => item.key), ...sub.overflowPaths.map(path => String(path[4]))]);
          const allWired = grouped && Object.entries(step.in[key]).every(([k, v]) => reference(v) && wiredKeys.has(k));
          return <Fragment key={key}>
            <div className={'port ' + (inspector ? 'inspector-port ' : '') + (at(key).length ? 'has-problem' : '')} title={at(key).map(problem => problem.message).join('\n') || type(port)} onClickCapture={click(path)}>
              {!open && <label>{key}{at(key).length > 0 && <span className="problem-mark">!</span>}</label>}
              <div className="field-slot" data-port={handle(path)}>
                <Field {...fieldProps} label={key} closed={!open} references={!record} port={port} value={value} path={path} socket={socket} issues={at(key)}
                  linkedSummary={direct ? <>{sourceTag(direct.from, allSources)}{resolved && <Value value={shownRecord.inputs[key]} port={port} compact />}</>
                    : allWired && <span className="source-tag" aria-hidden="true" />}
                  workflowDefinition={workflowDefinition} ownerName={nodeName(step.use)} onExpose={ask}
                  onChange={edit && ((next, group) => edit(current => set(current, path, next), group))}>
                  {open && connectHere(path)}{open && ask(path, port, value)}
                </Field>
              </div>
              {open && <Messages items={at(key)} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
            </div>
            {sub?.items?.map(item => <div className="port sub-input-port" key={item.key} onClickCapture={click(item.path)}>
              <Handle type="target" position={Position.Left} id={handle(item.path)} data-type={item.kind || undefined} isConnectable={false} />
              {item.allPaths.slice(1).map(hiddenTarget)}
              <span className="sub-input-key">· {item.key}</span>
              <div className="field-slot"><div className="field summary linked">
                {sourceTag(item.from, allSources)}
                {item.sources.length > 1 && <span className="source-count" title={item.sources.map(from => '=' + from.join('.')).join(', ')}>+{item.sources.length - 1}</span>}
                {item.allPaths.length === 1 && item.path.length === 5 && Object.hasOwn(shownRecord?.inputs?.[key] ?? {}, item.key)
                  && <Value value={shownRecord.inputs[key][item.key]} compact />}
              </div></div>
            </div>)}
            {sub?.overflowPaths.length > 0 && <div className="port sub-input-port sub-input-overflow" onClickCapture={click(path)}>
              <span>+{sub.overflowPaths.length} more {sub.overflowPaths.length === 1 ? 'link' : 'links'}</span>
            </div>}
          </Fragment>;
        })}
        {open && <Messages items={at('after')} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
      </Section>
      <Section className={inspector ? 'inspector-section outputs' : 'outputs'}>
        {inspector && <h4>Outputs</h4>}
        {Object.entries(outputs).flatMap(([key, port]) => [[key, port], ...objectFields(port)].map(([label, description], index) => {
          const path = index ? [name, key, label] : [name, key];
          const outName = exposedOutputName(workflow, path);
          return <div className={'port output field-entry' + (inspector ? ' inspector-port' : '') + (index ? ' sub-port' : '')}
            key={handle(path)} title={type(description)} data-port={handle(path)} onClickCapture={click(path)}>
            {open ? <FieldLabel label={index ? key + '.' + label : label} port={description} actions={<div className="field-actions">
              {outName !== undefined
                ? <button type="button" className="quiet exposed-link" title={'Jump to output ' + outName} onClick={() => data.jumpToOutput(outName)}>Output: {outName}</button>
                : <button type="button" className="quiet expose" disabled={notice?.checking} onClick={() => exposePort({ type: 'source', path })}>Give this back</button>}
            </div>} /> : <span>{label}</span>}
            {!open && !index && outName && outName !== label && <span className="exposed-tag" title={'Workflow output: ' + outName}>→ {outName}</span>}
            {source?.(path, description)}
            {!open && !index && <div className="field-slot">{shownRecord?.outputs && Object.hasOwn(shownRecord.outputs, key) && <Value value={shownRecord.outputs[key]} port={port} compact />}</div>}
          </div>;
        }))}
      </Section>
    </> : <>{inspector && children}<BoundaryPorts {...{ id, data, open, inspector, fieldProps, click, target, source, at, connectHere, addPort, cards }} /></>}
    </div>
  </Container>;
}

function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data }) {
  const x1 = sourceX + 24, x2 = targetX - 24;
  let path;
  if (!data?.skipLane || x2 <= x1 + 8 || data.obstacleTop < data.obstacleBottom
    && (Math.min(sourceY, targetY) > data.obstacleBottom + 10 || Math.max(sourceY, targetY) < data.obstacleTop - 10)) {
    [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  } else {
    const offset = 18 + (Math.abs(data.skipLane) - 1) * 14;
    const laneY = data.laneY ?? (data.skipLane > 0 ? data.obstacleTop - offset : data.obstacleBottom + offset);
    const r = Math.min(14, Math.abs(laneY - sourceY) / 2, Math.abs(laneY - targetY) / 2, (x2 - x1) / 2);
    const dir1 = Math.sign(laneY - sourceY), dir2 = Math.sign(targetY - laneY);
    path = `M ${sourceX} ${sourceY} L ${x1 - r} ${sourceY} Q ${x1} ${sourceY} ${x1} ${sourceY + dir1 * r}`
      + ` L ${x1} ${laneY - dir1 * r} Q ${x1} ${laneY} ${x1 + r} ${laneY}`
      + ` L ${x2 - r} ${laneY} Q ${x2} ${laneY} ${x2} ${laneY + dir2 * r}`
      + ` L ${x2} ${targetY - dir2 * r} Q ${x2} ${targetY} ${x2 + r} ${targetY} L ${targetX} ${targetY}`;
  }
  return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />;
}

const nodeTypes = { step: Step };
const edgeTypes = { flow: FlowEdge };
const cardStyle = Object.fromEntries(Object.entries(cardGeometry).map(([name, value]) => ['--card-' + name, value + 'px']));
const minZoom = 0.15, maxZoom = 1.5;
function fitted(nodes, edges, width, height) {
  const box = getNodesBounds(nodes), ids = new Set(nodes.map(node => node.id));
  for (const { source, target, data } of edges) {
    if (!data?.skipLane || !Number.isFinite(data.laneY) || !ids.has(source) || !ids.has(target)) continue;
    const top = Math.min(box.y, data.laneY - 14), bottom = Math.max(box.y + box.height, data.laneY + 14);
    box.y = top;
    box.height = bottom - top;
  }
  return getViewportForBounds(box, width, height, minZoom, 1, 0.06);
}

function Fit({ ready, nodes, edges, width, height }) {
  const done = useRef(false);
  const { setViewport } = useReactFlow();
  useEffect(() => {
    if (!done.current && ready && width && height) {
      done.current = true;
      setViewport(fitted(nodes, edges, width, height));
    }
  }, [ready, nodes, edges, width, height, setViewport]);
  return null;
}

const room = (overflow, start, size, end, delta) => delta && /auto|scroll/.test(overflow) && (delta < 0 ? start > 0 : start + size < end);
const scrolls = (element, boundary, dx, dy) => {
  for (; element !== boundary; element = element.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(element);
    if (room(overflowY, element.scrollTop, element.clientHeight, element.scrollHeight, dy) || room(overflowX, element.scrollLeft, element.clientWidth, element.scrollWidth, dx)) return true;
  }
};

function Named({ name, onChange, names = [], label = 'Name' }) {
  const [draft, change] = useState(name), cancelled = useRef(false);
  useEffect(() => change(name), [name]);
  return <input className="nodrag" aria-label={label} value={draft} data-draft={draft !== name} disabled={!onChange}
    onChange={event => { event.target.setCustomValidity(''); change(event.target.value); }}
    onBlur={event => {
      const next = cancelled.current ? name : draft;
      cancelled.current = false; change(next);
      if (next !== name && names.includes(next)) {
        event.target.setCustomValidity('This name is already used.'); event.target.reportValidity();
      } else onChange?.(next);
    }}
    onKeyDown={event => {
      if (event.key === 'Enter') event.currentTarget.blur();
      if (event.key === 'Escape') { event.preventDefault(); cancelled.current = true; event.currentTarget.setCustomValidity(''); event.currentTarget.blur(); }
    }} />;
}

function QuickAdd({ at, from, catalog, definition, revision, workflowName, availablePlugins, onAddPlugin, busy, active, onChoose, onExpose, onClose }) {
  const [search, setSearch] = useState(''), [index, setIndex] = useState(0), panel = useRef(null), id = useId();
  const view = useStore(state => state.transform), width = useStore(state => state.width), height = useStore(state => state.height);
  const source = from?.type === 'source', path = from?.path;
  const fits = useFits(definition, source ? ['source', ...path] : path, revision, workflowName);
  const isBox = !source && (isBoxPort(from?.port) || fits.result?.kind === 'box');
  const expose = source ? path.length >= 2 && path[0] !== 'inputs' : path?.[0] === 'steps' && path[2] === 'in';
  const candidates = fits.state === 'loading' ? [] : fits.result && matching(fits.result.candidates, search);
  const nodes = candidates ? candidates.filter(node => node.status !== 'incompatible') : groups(catalog, search).flatMap(([, group]) => group.filter(node => !node.problem));
  if (isBox && 'inline workflow'.includes(search.trim().toLowerCase())) nodes.push({ name: 'Inline workflow', inline: true });
  if (!isBox && candidates) nodes.push(...candidates.filter(node => node.status === 'incompatible'));
  const plugins = filterPlugins(availablePlugins, search);
  const current = Math.min(index, nodes.length - 1);
  const choose = node => onChoose(node.inline ? inlineWorkflow() : node.name, isBox, node);
  useEffect(() => { document.getElementById(id + current)?.scrollIntoView({ block: 'nearest' }); }, [id, current, search, catalog]);
  useEffect(() => {
    const down = event => { if (active && !panel.current.contains(event.target)) onClose(); };
    const key = event => { if (active && event.key === 'Escape' && !event.isComposing) { event.preventDefault(); onClose(); } };
    document.addEventListener('pointerdown', down, true); document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); };
  });
  return <div className="quick" ref={panel} style={place(at, { x: view[0], y: view[1], zoom: view[2] }, width, height)} aria-busy={busy}>
    <input autoFocus role="combobox" aria-label={isBox ? 'Node in box' : 'Add a step'} aria-expanded="true" aria-controls={id} aria-activedescendant={nodes.length ? id + current : undefined} placeholder="Find a node…" value={search}
      onChange={event => { setSearch(event.target.value); setIndex(0); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) { event.stopPropagation(); return; }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setIndex((current + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % (nodes.length || 1)); }
        if (event.key === 'Enter' && nodes[current] && !busy && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) { event.preventDefault(); choose(nodes[current]); }
      }} />
    {expose && <div className="card-controls">
      <button type="button" className="quiet" disabled={busy} onClick={() => onExpose()}>{source ? 'Give this back' : 'Ask for this when run'}</button>
      <button type="button" className="quiet" disabled={busy} onClick={() => onExpose(at)}>{source ? 'Give this back (new Outputs card here)' : 'Ask for this (new Inputs card here)'}</button>
    </div>}
    <FitStatus fits={fits} />
    <div role="listbox" id={id}>
      {nodes.map((node, i) => <div role="option" id={id + i} key={node.name} aria-selected={i === current} onClick={() => !busy && choose(node)}>
        <CandidateLabel node={node} /></div>)}
      {fits.state !== 'loading' && !nodes.length && !plugins.length && <p className="empty-search">No matching nodes or plugins.</p>}
      <AvailablePlugins entries={plugins} onAdd={onAddPlugin} />
    </div>
  </div>;
}

// Remounts and undo/redo restore the same outputs object. Keep draft status with that snapshot in memory.
const outputDrafts = new WeakMap();

export function hasUnwiredOutputs(workflow) {
  const nested = value => !!value && typeof value === 'object' &&
    (outputDrafts.get(value.use?.outputs)?.size > 0 || Object.values(value).some(nested));
  return outputDrafts.get(workflow?.outputs)?.size > 0 || nested(workflow?.steps) ||
    Object.values(workflow?.inputs || {}).some(port => nested(port?.default));
}

function stepValues(record, node, name, onUse, onCall, disabled) {
  const calls = onCall ? Object.entries(record.steps || {}) : [];
  const failed = calls.find(([, call]) => call.state === 'failed' || call.state === 'interrupted');
  return <>
    <h4>Returned</h4><Value value={record.outputs ?? undefined} port={{ fields: node?.outputs }} path={[name]} onUse={onUse} />
    <details className="step-result-received" open={record.state === 'failed' && !Object.keys(record.outputs || {}).length}>
      <summary>Received</summary><Value value={record.inputs ?? undefined} port={{ fields: node?.inputs }} />
    </details>
    {failed && <button type="button" disabled={disabled} onClick={() => onCall(failed[0])}>Jump to failed call</button>}
    {calls.map(([key, call]) =>
      <button type="button" className="call" key={key} disabled={disabled} onClick={() => onCall(key)}>
        {record.workflow ? key : 'Call ' + key} · {call.node} · <span className={'state ' + call.state}>{call.state}</span> · <Duration record={call} />
      </button>)}
  </>;
}

export function Canvas(props) {
  return <ReactFlowProvider><CanvasView {...props} /></ReactFlowProvider>;
}

function CanvasView({ workflow, workflowName = '', catalog, onEdit, record, availablePlugins = [], onAddPlugin, onInspect, onRunNode, readOnlyMode, stepRun, livePickRef, editorSelectionRef, onDismissStepRun, onOpenRun, openRunDisabled = false, onRetryFollow, onStopLiveRun, stoppingLiveRun, onTriggerFromRun, onRunPart, runningPart, runPartTitle, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', onFrom, onCall, onOpen, onSave, opening, onCheck, checkNow = false, flushRef, onUse, pendingSource, onConnected, runInputsOpen = false, canvasCovered = false, focusRequest = null, scope = '(inline)', trail = ['Workflow'] }) {
  if (record || readOnlyMode === 'plugin') onEdit = undefined;
  const localEditorSelRef = useRef([]), localLivePickRef = useRef({ runId: '', picked: false });
  const lastEditorSelectionRef = editorSelectionRef || localEditorSelRef;
  const manualLivePickRef = livePickRef || localLivePickRef;
  const userPickedInRunRef = useRef(false), previousRun = useRef(record?.id);
  const [unwiredOutputs, setUnwiredOutputs] = useState(outputDrafts.get(workflow.outputs) ?? new Set());
  const markUnwired = (name, unwired) => setUnwiredOutputs(previous => {
    const next = new Set(previous);
    if (unwired) next.add(name);
    else next.delete(name);
    return next;
  });
  useLayoutEffect(() => {
    const restored = outputDrafts.get(workflow.outputs);
    setUnwiredOutputs(previous => {
      if (restored) return restored;
      const pending = [...previous].filter(name => workflow.outputs?.[name] === '');
      return pending.length === previous.size ? previous : new Set(pending);
    });
  }, [workflow.outputs]);
  useLayoutEffect(() => {
    if (workflow.outputs) outputDrafts.set(workflow.outputs, unwiredOutputs);
  }, [workflow.outputs, unwiredOutputs]);
  const [catalogOpen, setCatalogOpen] = useState(true), [pinnedCardIds, setPinnedCardIds] = useState(new Set());
  const [runHoverStep, setRunHoverStep] = useState('');
  const [hovered, setHovered] = useState(null);
  const dragSocket = useRef(null);
  const selecting = useStore(state => state.userSelectionActive);
  const toggle = id => setPinnedCardIds(previous => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const remapPins = changes => setPinnedCardIds(previous => {
    const next = new Set(previous);
    for (const [from, to] of changes) if (next.delete(from) && to) next.add(to);
    return next;
  });
  const [spliceHoverEdge, setSpliceHoverEdge] = useState(null), [dropPicker, setDropPicker] = useState(null);
  const [fitRequest, requestFit] = useState(0), [popup, setPopup] = useState(null), [extracting, setExtracting] = useState(null);
  const canvas = useRef(null), frame = useRef(null), drag = useRef({}), latest = useRef({ workflow, onEdit });
  const flow = useReactFlow();
  const [checked, setChecked] = useState({ document: null, revision: '', report: emptyReport });
  const [error, setError] = useState('');
  const key = content(workflow);
  const definition = useMemo(() => JSON.parse(key), [key]);
  const accept = useCallback(result => { setError(''); setChecked(result); onCheck?.(result); }, [onCheck]);
  const [notice, propose, tell, cancel, probe] = useProposal(workflow, onEdit, scope, revision, drafts, draftPrefix, accept);
  const receive = useCallback(report => accept({ document: key, revision, report }), [key, revision, accept]);
  const fail = useCallback(error => {
    setError(error);
    if (error) {
      setChecked({ document: null, revision, report: emptyReport });
      onCheck?.({ document: key, revision, report: emptyReport, error });
    }
  }, [key, revision, onCheck]);
  const fresh = checked.document === key && checked.revision === revision && !error;
  const [waiting, flushCheck] = useCheckDelay(key, revision, fresh || checkNow, flushRef);
  useReply(!fresh && !waiting && op.check, [definition], receive, fail);
  const report = useMemo(() => ({ ...checked.report, references: activeReferences(workflow, checked.report) }), [workflow, checked.report]);
  latest.current = { workflow, onEdit, revision, report, fresh, key, drafts };
  const id = useId();
  const records = record?.workflow ? record.steps || {} : record ? { node: record } : {};
  const width = useStore(state => state.width);
  const sizes = useStore(state => Object.fromEntries([...state.nodeLookup].map(([id, node]) => [id, node.measured])),
    (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(id => a[id]?.width === b[id]?.width && a[id]?.height === b[id]?.height));
  const height = useStore(state => state.height);
  const radius = useStore(state => Math.round(24 / state.transform[2]));
  const pinnedBounds = onEdit && pinnedCardIds.size ? Object.fromEntries([...pinnedCardIds].map(id =>
    [id, { width: cardGeometry.open, height: sizes[id]?.height }])) : undefined;
  const derived = graph(workflow, catalog, record, report, scope, width, pinnedBounds);
  const validIds = ids => ids.filter(id => derived.nodes.some(node => node.id === id) || derived.edges.some(edge => edge.id === id));
  const [selected, setSelected] = useState(() => ({ ids: !record && !readOnlyMode ? validIds(lastEditorSelectionRef.current) : [] }));
  const select = choice => setSelected(previous => ({ ...choice, focusKey: (previous.focusKey ?? 0) + 1 }));
  const selectedId = !selecting && selected.ids.length === 1 ? selected.ids[0] : undefined;
  const ensureVisible = useCallback(element => {
    const shift = reveal(element.getBoundingClientRect(), canvas.current.querySelector('.drawing').getBoundingClientRect());
    if (shift.x || shift.y) { const view = flow.getViewport(); flow.setViewport({ ...view, x: view.x + shift.x, y: view.y + shift.y }); }
  }, [flow]);
  const choose = choice => {
    const staying = choice.ids?.length === 1 && document.activeElement?.closest?.('.react-flow__node')?.getAttribute('data-id') === choice.ids[0];
    if (!staying) document.activeElement?.blur();
    const invalid = canvas.current.querySelector(':is(.step, .editor-inspector) :invalid:not([data-unwired])');
    if (invalid) {
      if (staying) document.activeElement.blur();
      invalid.reportValidity(); return false;
    }
    if (record) userPickedInRunRef.current = true;
    else if (stepRunOpen) manualLivePickRef.current.picked = true;
    select({ ids: [], ...choice }); return true;
  };
  useLayoutEffect(() => {
    const box = canvas.current.querySelector('.drawing').getBoundingClientRect(), view = flow.getViewport();
    if (frame.current) {
      const x = frame.current.left - box.left, y = frame.current.top - box.top;
      if (x || y) flow.setViewport({ ...view, x: view.x + x, y: view.y + y });
    }
    frame.current = box;
  });
  useEffect(() => {
    if (previousRun.current !== record?.id) {
      const returning = previousRun.current && !record?.id;
      const candidateIds = userPickedInRunRef.current ? selected.ids : lastEditorSelectionRef.current;
      previousRun.current = record?.id;
      userPickedInRunRef.current = false;
      select({ ids: returning ? validIds(candidateIds) : [] });
    } else if (!record && !readOnlyMode) lastEditorSelectionRef.current = selected.ids;
  }, [record?.id, readOnlyMode, selected.ids]);
  const failed = Object.keys(records).find(name => records[name].state === 'failed');
  const last = record?.state === 'done' ? (record.workflow ? lastFinishedStep(record) : 'node') : undefined;
  useEffect(() => {
    if (!userPickedInRunRef.current && (failed || last)) select({ ids: [handle(['steps', failed || last])] });
  }, [failed, last, record?.id, record?.state]);
  const jumpTo = target => {
    if (target && derived.nodes.some(node => node.id === target.nodeId)) choose({ ids: [target.nodeId], field: target.field });
  };
  const onJumpReference = value => jumpTo(referenceTarget(value, workflow));
  const jumpToOutput = key => {
    const card = boundaryCards(workflow, 'outputs').find(card => card.ports.includes(key));
    if (card) jumpTo({ nodeId: card.nodeId, field: ['outputs', key] });
  };
  const handledFocus = useRef(null);
  useEffect(() => {
    if (!focusRequest || handledFocus.current === focusRequest.id) return;
    handledFocus.current = focusRequest.id;
    if (focusRequest.showReport) {
      const panel = canvas.current.querySelector(':scope > .canvas-main > details.report');
      if (panel) {
        panel.open = true;
        panel.focus({ preventScroll: true });
        panel.scrollIntoView({ block: 'nearest' });
      }
    } else jumpTo(focusRequest);
  }, [focusRequest?.id]);
  const selection = selectedId ? parseHandle(selectedId) : [];
  const names = selected.ids.map(parseHandle).filter(path => path[0] === 'steps' && path.length === 2 && workflow.steps?.[path[1]]).map(path => path[1]);
  const name = selection[0] === 'steps' && selection.length === 2 ? selection[1] : '';
  const step = workflow.steps?.[name];
  const stepDoc = docText(step).trim();
  const child = records[name];
  const boundary = selectedId && parseBoundaryCard(selectedId);
  const edge = derived.edges.find(edge => edge.id === selectedId);
  const renameStep = (from, to) => {
    const nextId = handle(['steps', to]);
    if (!choose({ ids: [nextId] })) return;
    remapPins([[handle(['steps', from]), nextId]]);
    onEdit(current => rename(current, 'steps', { [from]: to }, report));
  };
  const inputPort = (current, path) => portAt(current, path.slice(0, 4), catalog, report.nodes);
  const remove = (ids = selected.ids) => {
    if (!onEdit) return false;
    if (edge && ids.includes(edge.id)) {
      const output = selection[0] === 'outputs' && selection.length === 2;
      onEdit(current => {
        if (edge.data?.from && valueAt(current, selection) !== '=' + edge.data.from.join('.')) return current;
        const parentPort = portAt(current, selection.slice(0, -1), catalog, report.nodes);
        const openKey = kind(parentPort) === 'object' && !parentPort.fields;
        const next = set(current, selection, output || openKey ? '' : undefined);
        // Attach the draft only to the snapshot that actually lost its connection.
        if (output) outputDrafts.set(next.outputs, new Set(outputDrafts.get(current.outputs) ?? unwiredOutputs).add(selection[1]));
        return next;
      });
      select({ ids: [] });
      return;
    }
    const cards = ids.map(id => [id, parseBoundaryCard(id)]).filter(([, card]) => card)
      .sort(([, a], [, b]) => Number(a.primary) - Number(b.primary));
    const changes = [], messages = [];
    let next = workflow, nextId;
    for (const id of ids) {
      const path = parseHandle(id), name = path[1];
      if (path.length !== 2 || path[0] !== 'steps' || !next.steps?.[name]) continue;
      next = set(next, ['steps', name], undefined);
      changes.push([id]);
    }
    for (const [id, card] of cards) {
      const result = removeOrPromoteBoundaryCard(next, card.kind, card.cardId);
      if (!result) continue;
      next = result.workflow;
      nextId = result.nextNodeId;
      changes.push([id]);
      if (result.promotedFrom) changes.push([result.promotedFrom, nextId]);
      if (result.movedCount) messages.push('Moved ' + result.movedCount + (result.movedCount === 1 ? ' port' : ' ports') + ' to ' + result.targetTitle + '.');
    }
    if (!changes.length) {
      if (cards.length) tell('Delete ports individually in the inspector.', 'info');
      return false;
    }
    onEdit(() => next);
    remapPins(changes);
    setRunHoverStep('');
    select({ ids: ids.length === 1 && nextId ? [nextId] : [] });
    if (messages.length) tell(messages.join(' ') + ' Press Undo to restore.', 'info');
  };
  const grouping = !!onEdit && names.length >= 1 && fresh && !notice?.checking;
  const live = !record && !stepRun?.removed && stepRun?.record;
  const stepRecords = live?.workflow ? live.steps || {} : {};
  const failedStepRun = Object.keys(stepRecords).find(key => stepRecords[key]?.state === 'failed');
  const liveRunning = live?.state === 'running' || live?.state === 'waiting' || (!live && !stepRun?.removed && !stepRun?.error && !!stepRun?.id);
  const fullDone = !stepRun?.step && live?.state === 'done';
  const showOutputs = fullDone && !step && !!(Object.keys(live.workflow?.outputs || {}).length || Object.keys(live.outputs || {}).length);
  const inspectedName = stepRecords[name] ? name
    : live?.state === 'failed' && failedStepRun ? failedStepRun
    : stepRun?.step && stepRecords[stepRun.step] ? stepRun.step
    : fullDone && !step && !showOutputs ? lastFinishedStep(live) : '';
  const inspected = inspectedName ? stepRecords[inspectedName] : null;
  const stepRunStale = !!stepRun && !stepRun.removed && stepRun.snapshot !== key;
  const stepRunTime = live && (live.finished || live.started || live.created);
  const stepRunTimeLabel = live?.finished ? 'Finished ' : live?.started ? 'Started ' : live?.created ? 'Created ' : '';
  const stepRunOpen = !record && !!stepRun && !!(live || stepRun.error || stepRun.id);
  useEffect(() => {
    if (!stepRun?.id) return;
    if (manualLivePickRef.current.runId !== stepRun.id) manualLivePickRef.current = { runId: stepRun.id, picked: false };
    if (document.activeElement?.closest?.('input, textarea, select, [contenteditable]')) return;
    const current = manualLivePickRef.current;
    if (failedStepRun && !current.picked && !current.revealed && workflow.steps?.[failedStepRun]) {
      current.revealed = true;
      select({ ids: [handle(['steps', failedStepRun])] });
    }
  }, [stepRun?.id, failedStepRun]);
  useEffect(() => { setRunHoverStep(''); }, [runningPart, stepRunOpen, stepRun?.id, record?.id]);
  const previousResult = useRef(null);
  useEffect(() => {
    const opened = stepRunOpen && (!previousResult.current || previousResult.current.id !== stepRun.id);
    previousResult.current = stepRunOpen ? { id: stepRun.id } : null;
    if (!opened) return;
    const heading = canvas.current.querySelector('.step-result-head h3');
    if (heading) {
      heading.closest('.inspector').scrollTop = 0;
      if (document.activeElement === document.body) heading.focus({ preventScroll: true });
    }
    const element = canvas.current.querySelector('.react-flow__node.selected');
    if (element) ensureVisible(element);
  }, [stepRunOpen, stepRun?.id, ensureVisible]);
  const pointer = useRef(null), active = useSyncExternalStore(watch, owner) === (canvas.current?.closest('dialog') ?? null), panning = useKeyPress(active ? 'Space' : null);
  const dropPanel = useRef(null), dropPointer = useRef(null);
  const prevRunInputsOpen = useRef(runInputsOpen);
  useLayoutEffect(() => {
    if (prevRunInputsOpen.current !== runInputsOpen) cancel();
    prevRunInputsOpen.current = runInputsOpen;
  }, [runInputsOpen]);
  useEffect(() => { setDropPicker(null); }, [workflow, revision, record, runInputsOpen]);
  useEffect(() => {
    if (!dropPicker) return;
    const panel = dropPanel.current;
    panel.focus({ preventScroll: true });
    dropPointer.current = null;
    const down = event => { if (!panel.contains(event.target)) setDropPicker(null); };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [dropPicker?.options]);
  useEffect(() => {
    dropPanel.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [dropPicker?.index]);
  const dataEdge = edgeId => edgeId && report.references.find(ref => handle(ref.path) === edgeId);
  const open = (client, from, spliceEdgeId) => {
    if (spliceEdgeId && !fresh) return tell('Wait for checking to finish before splicing.');
    const ref = dataEdge(spliceEdgeId);
    const spliceTarget = ref && { from: ref.from, path: ref.path, revision, doc: key };
    const box = canvas.current.querySelector('.drawing').getBoundingClientRect();
    cancel(); setDropPicker(null);
    setPopup({ at: flow.screenToFlowPosition(client ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 }), from, spliceEdgeId, spliceTarget });
  };
  const closePopup = () => setPopup(null);
  const dismissPopup = () => { cancel(); closePopup(); canvas.current.querySelector('.react-flow').focus(); };
  const cancelPending = () => { cancel(); onConnected?.(); };
  const exists = from => !!flow.getInternalNode(from.nodeId)?.internals.handleBounds?.[from.type]?.some(dot => dot.id === from.id);
  const exposePort = ({ type, path, port, value }, newCardPosition, cardId = '') => propose(current => {
    if (type === 'source') {
      const key = unique(current.outputs, String(path.at(-1)));
      return { workflow: expose(current, 'outputs', path[0], path[1], undefined, { path, newCardPosition, cardId }), path: ['outputs', key], socket: path };
    }
    const targetPort = inputPort(current, path);
    const input = /^\d+$/.test(path.at(-1)) ? path[3] : path.at(-1);
    return { workflow: expose(current, 'inputs', path[1], input, port ?? targetPort, {
      path, currentValue: value, newCardPosition, cardId: '', boxInputs: resolveBoxInputs(catalog, report), targetPort,
    }), path };
  });
  const dropOnCard = async (from, targetId, client) => {
    if (!targetId || !derived.nodes.some(node => node.id === targetId)) return;
    if (targetId === from.nodeId) return tell('Connect to another step or Outputs card.');
    const card = parseBoundaryCard(targetId);
    if (card?.kind === 'inputs') return tell('Outputs cannot connect into Inputs.');
    if (card?.kind === 'outputs') return exposePort(from, undefined, card.cardId);
    const [kind, name] = parseHandle(targetId);
    if (kind !== 'steps') return;
    if (!fresh || !latest.current.fresh || latest.current.key !== key || latest.current.revision !== revision) {
      tell('Wait for checking to finish before connecting.'); return;
    }
    const options = cardDropOptions(workflow, from.path, name, catalog, report);
    if (!options.length) return tell('No open inputs on this step.');
    const available = options.filter(option => !hasOverlappingInvalidDraft(latest.current.drafts, option.target, draftPrefix));
    if (!available.length) return tell(finishDraft);
    const result = await probe(available.map(option => ({ ...option, path: option.target })));
    if (!result) return;
    if (!result.valid.length) return tell(result.firstReason || 'This output does not fit any open input on ' + name + '.');
    if (result.valid.length === 1) return propose(() => result.valid[0]);
    const box = canvas.current.querySelector('.drawing').getBoundingClientRect();
    setDropPicker({ at: { x: client.x - box.left, y: client.y - box.top }, source: from.path, options: result.valid, index: 0 });
  };
  const pickPort = option => {
    setDropPicker(null);
    return propose(() => option);
  };
  const dismissPicker = () => {
    setDropPicker(null);
    canvas.current.querySelector('.react-flow')?.focus();
  };
  const portKey = event => {
    const { options, index } = dropPicker;
    if (event.key === 'Tab') { setDropPicker(null); return; }
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
    event.stopPropagation(); event.preventDefault();
    if (event.key === 'Escape') dismissPicker();
    else if (event.key === 'Enter') {
      if (!(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return pickPort(options[index]);
    } else setDropPicker({ ...dropPicker, index: (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length });
  };
  const edgeAt = target => {
    const hit = target.closest?.('.react-flow__edge');
    const id = hit?.getAttribute('data-id') || hit?.getAttribute('data-testid')?.replace(/^rf__edge-/, '');
    return dataEdge(id) && derived.edges.some(edge => edge.id === id) ? id : null;
  };
  const spliceEdge = async (edgeId, use, position, target) => {
    const current = latest.current;
    if (!fresh || !current.fresh) { tell('Wait for checking to finish before splicing.'); return false; }
    const ref = current.report.references.find(ref => handle(ref.path) === edgeId);
    if (!ref || current.revision !== (target?.revision ?? revision) || current.key !== (target?.doc ?? key) ||
      target && (handle(target.from) !== handle(ref.from) || handle(target.path) !== handle(ref.path))) {
      tell('This connection changed. Select it again to splice.'); return false;
    }
    const spliced = splice(current.workflow, edgeId, use, position, catalog, current.report);
    if (!spliced) { tell('Only data connections can be spliced.'); return false; }
    if (!spliced.tries.length) { tell(use + ' has no matching inputs and outputs to splice here.'); return false; }
    if (!await propose(() => spliced.tries)) return false;
    select(newStepSelection(spliced.name, use));
    return true;
  };
  const pick = async (use, isBox, candidate) => {
    const { at, from, spliceEdgeId } = popup;
    if (spliceEdgeId) {
      if (await spliceEdge(spliceEdgeId, use, at, popup.spliceTarget)) closePopup();
      return;
    }
    if (from && !exists(from)) { dismissPopup(); return; }
    if (!from) { if (addStep(use, at)) closePopup(); return; }
    if (isBox) {
      if (typeof use === 'string' && use === (typeof from.value === 'string' ? from.value : from.value?.use)) { dismissPopup(); return; }
      const chosen = { use };
      const next = kind(from.port) === 'list' ? current => [...(Array.isArray(current) ? current : from.port.default || []), chosen] : chosen;
      if (from.onChange) from.onChange(next);
      else onEdit(current => set(current, from.path, next));
      choose({ ids: [from.nodeId], field: from.path });
      closePopup();
      return;
    }
    if (!choose({})) return;
    let added;
    const done = await propose(before => (added = extend(before, use, at, from, catalog, report, candidate)).tries, (reason, first) => ({
      workflow: added.workflow, message: 'Added ' + use + ' unconnected' + (first ? '. ' + first.port + ': ' + reason : ': no matching ports.') }));
    if (done !== undefined) { select(newStepSelection(added.name, use)); closePopup(); }
  };
  useShortcuts({
    close: (event, typed) => {
      if (notice?.checking) { cancel(); return; }
      if (runInputsOpen) return false;
      if (dropPicker) dismissPicker();
      else if (typed) event.target.blur();
      else if (pendingSource) cancelPending();
      else if (selected.ids.length) choose({});
      else return false;
    },
    walk: event => {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const panel = event.target?.closest?.('.inspector');
        if (panel && panel.scrollHeight > panel.clientHeight) return false;
      }
      const next = !selectedId && derived.nodes.find(node => node.data.kind === 'step')?.id || neighbour(derived.nodes, selectedId, event.key);
      if (next) choose({ ids: [next] }); else return false;
    },
    delete: () => remove(),
    catalog: () => { if (onOpen || onEdit) setCatalogOpen(open => !open); else return false; },
    all: () => choose({ ids: Object.keys(workflow.steps || {}).map(id => handle(['steps', id])) }),
    rename: () => { if (onEdit && name) choose({ ids: [selectedId], field: 'name' }); else return false; },
    group: () => { if (grouping) makeNode(); else return false; },
    find: () => {
      if (!onEdit) return false;
      open(pointer.current, undefined, dataEdge(edge?.id) ? edge.id : undefined);
    },
    zoomIn: () => flow.zoomIn(), zoomOut: () => flow.zoomOut(),
    fit: () => requestFit(value => value + 1),
    fitSelected: () => { const picked = nodes.filter(node => selected.ids.includes(node.id)); if (picked.length) flow.setViewport(fitted(picked, edges, width, height)); else return false; },
  }, event => active && !canvasCovered && !outsideCanvas(event.target));
  useEffect(() => {
    const view = canvas.current.querySelector('.drawing');
    const wheel = event => {
      event.stopPropagation();
      const zooming = event.ctrlKey || event.metaKey, dx = event.deltaX || (event.shiftKey ? event.deltaY : 0), dy = event.shiftKey ? 0 : event.deltaY;
      if (!zooming && scrolls(event.target, view, dx, dy)) return;
      event.preventDefault();
      const { x, y, zoom } = flow.getViewport(), box = view.getBoundingClientRect();
      if (!zooming) { flow.setViewport({ x: x - dx, y: y - dy, zoom }); return; }
      const next = Math.min(maxZoom, Math.max(minZoom, zoom * Math.exp(-event.deltaY / 200))), at = { x: event.clientX - box.left, y: event.clientY - box.top };
      flow.setViewport({ x: at.x - (at.x - x) * next / zoom, y: at.y - (at.y - y) * next / zoom, zoom: next });
    };
    view.addEventListener('wheel', wheel, { capture: true, passive: false });
    return () => view.removeEventListener('wheel', wheel, { capture: true });
  }, [flow]);
  useEffect(() => {
    const clip = event => {
      if (canvasCovered || outsideCanvas(event.target) || outsideCanvas(document.activeElement)) return;
      if (!active || event.target.closest('input, textarea, select, [contenteditable]')) return;
      if (event.type === 'copy' && typeof window !== 'undefined' && window.getSelection?.()?.toString()) return;
      if (event.type === 'paste') {
        let clip;
        try { clip = onEdit && clipboard(event.clipboardData.getData('text/plain')); } catch (error) { tell(error.message); event.preventDefault(); return; }
        if (!clip) return;
        pasteSteps(clip, pointer.current && flow.screenToFlowPosition(pointer.current));
      } else {
        if (!names.length || !fresh || event.type === 'cut' && !onEdit) return;
        event.clipboardData.setData('text/plain', copy(workflow, names, report, Object.fromEntries(derived.nodes.map(node => [node.id, node.position]))));
        if (event.type === 'cut') remove(names.map(name => handle(['steps', name])));
      }
      event.preventDefault();
    };
    for (const type of ['copy', 'cut', 'paste']) document.addEventListener(type, clip);
    return () => { for (const type of ['copy', 'cut', 'paste']) document.removeEventListener(type, clip); };
  });
  const pasting = useRef(0);
  useEffect(() => () => { pasting.current++; }, []);
  const pasteSteps = async (clip, at) => {
    const lifetime = pasting.current;
    let checked;
    try { for await (checked of call(op.check, JSON.parse(content(clip)))) {} } catch (error) { tell(error.message); return; }
    if (lifetime !== pasting.current) return;
    const result = paste(latest.current.workflow, clip, checked, at);
    if (choose({ ids: result.names.map(id => handle(['steps', id])) })) latest.current.onEdit(current => paste(current, clip, checked, at).workflow);
  };
  const newStepSelection = (name, use) => {
    const inputs = describe(use, catalog).inputs;
    const first = firstMissingRequiredInput(inputs) ?? Object.keys(inputs || {})[0];
    return { ids: [handle(['steps', name])], field: first ? ['steps', name, 'in', first] : undefined };
  };
  const addStep = (use, position) => {
    const name = created(workflow, add(workflow, use, position));
    if (!choose(newStepSelection(name, use))) return;
    onEdit(current => add(current, use, position));
    return true;
  };
  const wire = async (source, target) => {
    const accepted = await propose(current => ({
      workflow: connectAt(current, source, target, inputPort(current, target), false, resolveBoxInputs(catalog, report)),
      path: target,
    }));
    if (accepted) onConnected?.();
  };
  const makeNode = () => {
    if (!grouping || !choose({ ids: selected.ids })) return;
    const choices = extractChoices(latest.current.workflow, names, report, catalog);
    const hasCrossingOutputs = choices.outputs.some(item => item.crossing);
    setExtracting({
      names: [...names],
      choices,
      inputs: [],
      outputs: hasCrossingOutputs ? [] : choices.outputs.filter(item => item.leaf).map(item => item.label),
      saveName: '',
      busy: false,
      error: '',
    });
  };
  const submitExtract = async event => {
    event.preventDefault(); event.stopPropagation();
    if (!extracting || extracting.busy) return;
    const beforeKey = content(workflow);
    setExtracting(previous => previous ? { ...previous, busy: true, error: '' } : null);
    try {
      let result;
      for await (result of call(op.extract, workflow, extracting.names, extracting.inputs, extracting.outputs)) {}
      if (!result) throw new Error('No result returned from extract.');
      let nextWorkflow = result.workflow;
      const saveName = extracting.saveName.trim();
      let savedName = '';
      if (saveName) {
        let saved;
        for await (saved of call(op.save, saveName, '', result.inner)) {}
        savedName = saved.name;
        nextWorkflow = set(nextWorkflow, ['steps', result.name, 'use'], saved.name);
        await onCatalogChanged?.();
      }
      if (content(latest.current.workflow) !== beforeKey) {
        setExtracting(previous => previous ? {
          ...previous,
          busy: false,
          error: savedName
            ? `The workflow changed while extracting. Saved "${savedName}", but left the parent workflow unchanged.`
            : 'The workflow changed while extracting; try again.',
        } : null);
        return;
      }
      onEdit(() => nextWorkflow);
      setExtracting(null);
      select({ ids: [handle(['steps', result.name])], field: 'name' });
    } catch (error) {
      setExtracting(previous => previous ? { ...previous, busy: false, error: error.message } : null);
    }
  };
  const toggleExtractChoice = (field, label) => setExtracting(previous => previous && ({
    ...previous,
    [field]: previous[field].includes(label) ? previous[field].filter(item => item !== label) : [...previous[field], label],
  }));
  const scopePreview = runHoverStep && fresh && workflow.steps?.[runHoverStep] ? upstreamScope(workflow, runHoverStep, report) : null;
  const nodes = derived.nodes.map(node => {
    const active = node.id === selectedId, open = !!onEdit && pinnedCardIds.has(node.id);
    return { ...node, style: open ? { ...node.style, height: 'auto' } : node.style, selected: selected.ids.includes(node.id),
      data: { ...node.data, stepResult: !stepRunStale && node.data.kind === 'step' ? stepRecords[node.data.name] : undefined,
        liveInputs: !stepRunStale && node.data.kind === 'inputs' ? live?.inputs : undefined,
        liveOutputs: !stepRunStale && !stepRun?.step && node.data.kind === 'outputs' ? live?.outputs : undefined,
        workflow, catalog, edit: onEdit, report, scope, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision, drafts, onDraftChange, draftPrefix,
        onRunPart, runningPart, runPartTitle, trail, notice, propose, pendingSource, wire, fresh, flushCheck, availablePlugins, onAddPlugin, workflowDefinition: definition, workflowName, dragSocket, exposePort,
        inRunScope: scopePreview?.nodeIds.has(node.id), onRunHover: setRunHoverStep, scopePreview: node.data.name === runHoverStep ? scopePreview : null,
        active, open, toggle: () => toggle(node.id), unwiredOutputs, markUnwired, runInputsOpen, onJumpReference, jumpToOutput, focusKey: active ? selected.focusKey : undefined, focus: active ? selected.field : undefined, choose, renameStep, remove: () => remove([node.id]), ensureVisible },
    };
  });
  const spot = hovered ?? (selectedId ? { kind: edge ? 'edge' : 'node', id: selectedId } : null);
  const edges = derived.edges.map(edge => {
    const highlighted = spot?.kind === 'edge' ? edge.id === spot.id : edge.source === spot?.id || edge.target === spot?.id;
    return { ...edge, type: 'flow', selected: edge.id === selectedId,
      className: (edge.className || '') + (scopePreview?.edgeIds.has(edge.id) ? ' in-run-scope' : '') + (edge.id === spliceHoverEdge ? ' splice-target' : '')
        + (edge.data?.skipLane ? ' skip-wire' : '') + (spot ? highlighted ? ' highlighted' : ' dimmed' : ''),
    };
  });
  const selectedNode = nodes.find(node => node.id === selectedId);
  const selectedCard = boundary && selectedNode?.data;
  const closeInspector = <button type="button" className="quiet close" title={tip('close', 'Close')} onClick={() => choose({})}><Icon name="close" />Close</button>;
  const resultState = stepRun?.removed ? 'removed' : inspected?.state || live?.state || (stepRun?.error ? 'failed' : 'running');
  const resultError = !stepRun?.removed && (stepRun?.error || inspected?.error || live?.error);
  const resultNode = inspected && derived.nodes.find(node => node.id === handle(['steps', inspectedName]))?.data;
  const Result = selectedNode || edge ? 'section' : 'aside';
  const result = stepRunOpen && <Result inert={Result === 'aside' && runInputsOpen || undefined} className={selectedNode || edge ? 'inspector-section step-result' : 'inspector step-result'}>
    <header className="inspector-head step-result-head">
      <h3 tabIndex={-1}>{showOutputs ? 'Run outputs' : <>{selectedNode && 'Step Result · '}{inspectedName || stepRun.step || 'Step Result'}</>}</h3>
      {onDismissStepRun && <button type="button" className="quiet close" title="Dismiss" onClick={onDismissStepRun}><Icon name="close" />Dismiss</button>}
    </header>
    <div className="step-result-meta">
      <span className={'state ' + resultState}>{resultState}</span>
      {(inspected || live) && <Duration record={inspected || live} />}
      {stepRunStale && <span className="stale-badge">From earlier run</span>}
    </div>
    {(stepRun.id || stepRunTime) && <small>{stepRun.id && 'Run ' + stepRun.id}{stepRun.id && stepRunTime && ' · '}{stepRunTime && stepRunTimeLabel + new Date(stepRunTime).toLocaleString()}</small>}
    {!stepRun.removed && stepRun.followError && <p className="problem">{stepRun.followError} {onRetryFollow && <button type="button" onClick={onRetryFollow}>Retry</button>}</p>}
    {resultError && <p className="problem">{resultError}<DiagnosticAction message={resultError} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} /></p>}
    {stepRun.removed ? <p className="empty-outputs">This run was removed.</p> : showOutputs ? <Value value={live.outputs} port={{ fields: workflowDescription(report)?.outputs }} /> : inspected ?
      stepValues(inspected, resultNode, inspectedName, onUse, stepRun.id && onOpenRun && (key => onOpenRun(stepRun.id, [inspectedName, key])), openRunDisabled)
      : !stepRun.error && <small>{stepRun.step && ['running', 'waiting'].includes(resultState) ? 'Running up to ' + stepRun.step + '…' : 'Select a step that ran to inspect its result.'}</small>}
    <div className="row step-result-actions">
      {liveRunning && onStopLiveRun &&
        <button type="button" disabled={stoppingLiveRun} onClick={onStopLiveRun}>{stoppingLiveRun ? 'Stopping…' : 'Stop run'}</button>}
      {!stepRun.removed && stepRun.id && onOpenRun && <button type="button" disabled={openRunDisabled} onClick={() => onOpenRun(stepRun.id)}>Open full run</button>}
      {fullDone && !live.unsaved && workflowName && onTriggerFromRun &&
        <button type="button" className="quiet" onClick={() => onTriggerFromRun(workflowName, live.inputs || {})}>Run without you…</button>}
    </div>
  </Result>;

  const noticePath = notice?.path && parseHandle(notice.path);
  return <div className="canvas-layout" inert={canvasCovered || undefined} ref={canvas} style={cardStyle} data-editable={onEdit ? '' : undefined}
    onBlur={event => { if (waiting && !event.currentTarget.contains(event.target)) flushCheck(); }}>
    {(onOpen || onEdit) && (catalogOpen ?
      <NodeList catalog={catalog} onAdd={onEdit && addStep} onOpen={onOpen} opening={opening} onInspect={onInspect} onRunNode={onRunNode}
        availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} onCollapse={() => setCatalogOpen(false)} />
      : <div className="catalog-collapsed"><button type="button" className="catalog-toggle" title={tip('catalog', 'Show nodes')} onClick={() => setCatalogOpen(true)}>Nodes</button></div>)}
    <div className="canvas-main">
    {!record && error && <p className="notice problem">{error}</p>}
    {notice && !notice.checking && (!noticePath || noticePath.length > 4 && !pinnedCardIds.has(handle(noticePath.slice(0, 2)))) &&
      <p className={'notice ' + (notice.kind || 'problem')} role={notice.kind === 'info' ? 'status' : 'alert'}>{notice.message}</p>}
    {pendingSource && <div className="notice use-value">Use <code>={pendingSource.join('.')}</code> · Choose an input to connect.<button title={tip('close', 'Cancel')} type="button" onClick={cancelPending}>Cancel</button></div>}
    <div className="canvas" data-pending-source={pendingSource ? '' : undefined}>
      <div className="drawing" onPointerMove={event => { pointer.current = { x: event.clientX, y: event.clientY }; }} onPointerLeave={() => { pointer.current = null; }}
        onDragOver={event => {
          if (!onEdit || !event.dataTransfer.types.includes(nodeMime)) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
          setSpliceHoverEdge(edgeAt(event.target));
        }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setSpliceHoverEdge(null); }}
        onDrop={event => {
          setSpliceHoverEdge(null);
          const name = event.dataTransfer.getData(nodeMime);
          if (!onEdit || !name) return;
          event.preventDefault();
          const broken = catalog.find(node => node.name === name && node.problem);
          if (broken) return tell(broken.problem);
          if (!fresh && event.target.closest?.('.react-flow__edge')) return tell('Wait for checking to finish before splicing.');
          const position = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
          const target = edgeAt(event.target);
          if (target) return spliceEdge(target, name, position);
          addStep(name, position);
        }}>
        <ReactFlow id={id} tabIndex={-1} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} minZoom={minZoom} maxZoom={maxZoom} className={panning ? 'panning' : undefined} zoomOnDoubleClick={false} selectNodesOnDrag={false} ariaLabelConfig={{ 'controls.zoomIn.ariaLabel': tip('zoomIn', 'Zoom In'), 'controls.zoomOut.ariaLabel': tip('zoomOut', 'Zoom Out') }}
          nodesDraggable={!!onEdit && !notice?.checking && !panning} nodesConnectable={!!onEdit} deleteKeyCode={null} connectOnClick multiSelectionKeyCode={active ? 'Shift' : null} selectionKeyCode={active ? 'Shift' : null} panActivationKeyCode={active ? 'Space' : null} disableKeyboardA11y
          onNodeDragStart={() => { drag.current = {}; }} onSelectionDragStart={() => { drag.current = {}; }}
          onNodeClick={(event, node) => { if (!event.shiftKey && node.id !== selectedId && !event.target.closest('.react-flow__handle')) choose({ ids: [node.id] }); }} onPaneClick={() => choose({})}
          onNodesChange={changes => {
            if (changes.some(change => change.type === 'select')) choose({ ids: applyNodeChanges(changes, nodes).filter(node => node.selected).map(node => node.id) });
            latest.current.onEdit?.(current => {
              let next = current;
              for (const change of changes) if (change.type === 'position' && change.position) next = set(next, ['view', 'positions', change.id], change.position);
              return next;
            }, drag.current);
          }}
          onConnect={edge => wire(parseHandle(edge.sourceHandle), parseHandle(edge.targetHandle))} connectionRadius={radius}
          onConnectEnd={(event, { fromHandle, toHandle }) => {
            const { clientX: x, clientY: y } = event.changedTouches?.[0] ?? event, hit = document.elementFromPoint(x, y);
            if (!fromHandle) return;
            const field = fromHandle.type === 'target' && dragSocket.current?.id === fromHandle.id ? dragSocket.current : undefined;
            const from = { ...field, type: fromHandle.type, path: parseHandle(fromHandle.id), nodeId: fromHandle.nodeId, id: fromHandle.id };
            if (!onEdit || !active || toHandle || !/^(pointer|mouse|touch)(up|end)$/.test(event.type) || !hit || !canvas.current.contains(hit) || !exists(from)) return;
            if (hit.matches('.react-flow__pane')) open({ x, y }, from);
            else if (from.type === 'source' && !hit.closest('.react-flow__handle')) return dropOnCard(from, hit.closest('.react-flow__node')?.getAttribute('data-id'), { x, y });
          }}
          onNodeMouseEnter={(_, node) => setHovered({ kind: 'node', id: node.id })} onNodeMouseLeave={() => setHovered(null)}
          onEdgeMouseEnter={(_, edge) => setHovered({ kind: 'edge', id: edge.id })} onEdgeMouseLeave={() => setHovered(null)}
          onEdgeClick={(_, edge) => choose({ ids: [edge.id] })}>
          <Fit key={fitRequest} ready={fitRequest > 0 || fresh || !!error} nodes={nodes} edges={edges} width={width} height={height} /><Background gap={22} size={1} />
          <Controls orientation="horizontal" showInteractive={false} showFitView={false}>
            <ControlButton className="react-flow__controls-fitview layout" title={tip('fit', 'Fit View')} aria-label="Fit View" onClick={() => requestFit(value => value + 1)}>Fit</ControlButton>
            {onEdit && <ControlButton className="layout" title="Tidy layout" disabled={!Object.keys(workflow.view?.positions || {}).length} onClick={() => { if (!choose({})) return; onEdit(current => set(current, ['view', 'positions'], undefined)); requestFit(value => value + 1); }}>Tidy</ControlButton>}
            {onEdit && names.length >= 1 && <ControlButton className="layout" title={tip('group')} disabled={!grouping} onClick={makeNode}>Make a node</ControlButton>}
          </Controls>
        </ReactFlow>
        {onEdit && !Object.keys(workflow.steps || {}).length && <div className="empty-canvas">{catalogOpen ? 'Click a node on the left or drag it onto the canvas to add a step, or press /.' : 'Press / to add a step or open Nodes.'}</div>}
      </div>
      {onEdit && dropPicker && <div ref={dropPanel} className="drop-picker" role="listbox" tabIndex={-1}
        aria-label={'Connect =' + dropPicker.source.join('.') + ' to'} aria-activedescendant={id + '-port-' + dropPicker.index}
        style={{ ...place(dropPicker.at, { x: 0, y: 0, zoom: 1 }, width, height), overflowY: 'auto' }} onKeyDown={portKey}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setDropPicker(null); }}>
        {dropPicker.options.map((option, index) => <button key={handle(option.target)} type="button" role="option" tabIndex={-1}
          id={id + '-port-' + index} aria-selected={dropPicker.index === index} onClick={() => pickPort(option)}
          onPointerMove={event => {
            if (dropPointer.current?.x === event.clientX && dropPointer.current?.y === event.clientY) return;
            dropPointer.current = { x: event.clientX, y: event.clientY };
            if (index !== dropPicker.index) setDropPicker({ ...dropPicker, index });
          }}>
          <span>{option.label}</span><small>{option.type}</small>
        </button>)}
      </div>}
      {onEdit && popup && <QuickAdd {...popup} catalog={catalog} definition={definition} workflowName={workflowName} revision={revision} busy={!!notice?.checking} active={active}
        availablePlugins={availablePlugins} onAddPlugin={onAddPlugin} onChoose={pick} onClose={dismissPopup}
        onExpose={at => { if (exists(popup.from)) exposePort(popup.from, at); closePopup(); }} />}
      {onEdit && !record && selectedNode && <Step key={selectedId} id={selectedId} data={selectedNode.data} inspector>{result}</Step>}
      {edge && <aside inert={runInputsOpen || undefined} className={onEdit ? 'inspector editor-inspector' : 'inspector'} data-id={selectedId}>
        <header className="inspector-head"><h3>Connection</h3>{closeInspector}</header>
        <section className="inspector-section">
          <p><code>{(edge.data.from || parseHandle(edge.sourceHandle)).join('.')}</code> → <code>{selection.slice(selection[0] === 'steps' ? 1 : 0).join('.')}</code></p>
          {onEdit && <button type="button" title={tip('delete', 'Delete connection')} onClick={() => remove()}>Delete connection</button>}
        </section>{result}
      </aside>}
      {!selectedNode && !edge && result}
      {readOnlyMode === 'plugin' && !onEdit && !record && selectedNode && <aside inert={runInputsOpen || undefined} className="inspector editor-inspector" data-id={selectedId}>
        <header className="inspector-head"><h3>{step ? name : selectedCard.title}</h3>{closeInspector}</header>
        {step && <><strong>{nodeName(step.use)}</strong>{stepDoc && <p className="node-doc">{stepDoc}</p>}<p>{docText(selectedNode.data.info) || docText(step.use)}</p></>}
        {(step ? ['inputs', 'outputs'] : [boundary.kind]).map(kind => <section key={kind} className="inspector-section">
          <h4>{kind === 'inputs' ? 'Inputs' : 'Outputs'}</h4>
          {Object.entries(step ? selectedNode.data[kind] : selectedCard.ports).map(([key, port]) => {
            const description = !step && kind === 'outputs' ? workflowDescription(report)?.outputs?.[key] : port;
            const value = step ? step.in?.[key] : kind === 'inputs' ? port?.default : port;
            return <div className="inspector-port" key={key}>
              <FieldLabel label={key} port={description || 'any'} />
              {(!step || kind === 'inputs') && (value === undefined ? <small>{step ? 'Not filled' : 'No default'}</small> : <Value value={value} port={description} />)}
            </div>;
          })}
        </section>)}
      </aside>}
      {record && selectedNode && (step || selectedCard) && <aside className="inspector">
        <header className="inspector-head"><h3>{step ? name : selectedCard.title}</h3>{closeInspector}</header>
        {step ? <>
          <div className="step-result-meta">
            {child && <><span className={'state ' + child.state}>{child.state}</span><Duration record={child} /></>}
            {onFrom && <button type="button" onClick={() => onFrom(name)}>Run from here</button>}
          </div>
          <p className="inspector-node">{nodeName(step.use)}</p>
          {stepDoc && <p className="node-doc">{stepDoc}</p>}
          {child?.error && <p className="problem">{child.error}</p>}
          {child && stepValues(child, selectedNode.data, name, onUse, onCall && (key => onCall([...(record.workflow ? [name] : []), key])))}
        </> : <>
          <Value value={boundaryCards(workflow, boundary.kind).length === 1 ? record[boundary.kind] : Object.fromEntries(
            Object.keys(selectedCard.ports).filter(key => Object.hasOwn(record[boundary.kind] || {}, key)).map(key => [key, record[boundary.kind][key]]))}
            port={{ fields: workflowDescription(report)?.[boundary.kind] }} /></>}
      </aside>}
      {extracting && <Dialog className="run-inputs extract-dialog" label="Make a node" onClose={() => { if (!extracting.busy) setExtracting(null); }}>
        <form onSubmit={submitExtract}>
          <h2>Make a node</h2>
          <small>Extracting: {extracting.names.join(', ')}</small>
          <section className="extract-section">
            <h4>Inputs to ask for</h4>
            {extracting.choices.inputs.map(item => {
              const checked = item.crossing || extracting.inputs.includes(item.label);
              const rawValue = workflow.steps?.[item.step]?.in?.[item.port];
              const hint = item.crossing
                ? 'from outside'
                : item.literal && rawValue !== undefined
                  ? JSON.stringify(rawValue)
                  : item.missing
                    ? 'unfilled'
                    : item.defaultValue !== undefined
                      ? 'default: ' + JSON.stringify(item.defaultValue)
                      : '';
              return <label className="extract-option" key={item.label}>
                <input type="checkbox" checked={checked} disabled={item.crossing || extracting.busy} onChange={() => toggleExtractChoice('inputs', item.label)} />
                <span><strong>{item.label}</strong><small>{hint}</small></span>
              </label>;
            })}
            {!extracting.choices.inputs.length && <small>No inputs</small>}
          </section>
          <section className="extract-section">
            <h4>Outputs to give back</h4>
            {extracting.choices.outputs.map(item => {
              const checked = item.crossing || extracting.outputs.includes(item.label);
              return <label className="extract-option" key={item.label}>
                <input type="checkbox" checked={checked} disabled={item.crossing || extracting.busy} onChange={() => toggleExtractChoice('outputs', item.label)} />
                <span><strong>{item.label}</strong><small>{item.crossing ? 'used outside' : item.leaf ? 'final output' : 'used inside'}</small></span>
              </label>;
            })}
            {!extracting.choices.outputs.length && <small>No outputs</small>}
            {extracting.choices.outputs.length > 0 && !extracting.choices.outputs.some(item => item.crossing) && !extracting.outputs.length && <small>Leaving all unchecked includes leaf outputs automatically.</small>}
          </section>
          <label>Save as reusable node<input aria-label="Save as reusable node" placeholder="Leave blank to keep inline" disabled={extracting.busy} value={extracting.saveName} onChange={event => setExtracting(previous => previous ? { ...previous, saveName: event.target.value } : null)} /></label>
          {extracting.error && <p className="problem" role="alert">{extracting.error}</p>}
          <div className="row"><button type="button" title={tip('close', 'Cancel')} disabled={extracting.busy} onClick={() => setExtracting(null)}>Cancel</button><button className="primary" type="submit" disabled={extracting.busy}>{extracting.busy ? 'Creating…' : 'Make node'}</button></div>
        </form>
      </Dialog>}
    </div>
    {!record && <details tabIndex={-1} className={'report ' + (report.problems.length ? 'has-problem' : '')} open={report.problems.length > 0}>
      <summary>{!fresh ? 'Checking… · ' : ''}{report.problems.length ? report.problems.length + ' problems' : 'Checked'}{report.unchecked.length ? ' · ' + report.unchecked.length + ' unchecked' : ''}</summary>
      {[...report.problems, ...report.unchecked].map((problem, i) => {
        const target = problemTarget(problem, workflow, scope);
        const text = <>{stepLabel(problem.step, scope)}, {problem.input}: {problem.message}</>;
        return <div key={i} className={'report-item ' + (i < report.problems.length ? 'problem' : 'unchecked')}>
          {target ? <button type="button" className="quiet report-link" onClick={() => jumpTo(target)}>{text}</button> : <span>{text}</span>}
          <DiagnosticAction message={problem.message} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />
        </div>;
      })}
    </details>}
    </div>
  </div>;
}
