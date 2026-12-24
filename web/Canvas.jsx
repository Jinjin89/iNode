import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Background, ControlButton, Controls, Handle, Position, ReactFlow, ReactFlowProvider, applyNodeChanges, getNodesBounds, getViewportForBounds, useKeyPress, useStore, useReactFlow, useUpdateNodeInternals } from '@xyflow/react';
import { add, content, diagnosticAction, extractChoices, graph, handle, parseHandle, problems, rename, resolveBoxInputs, set, type, kind, box, inputs as nodeInputs, reference, connectAt, emptyReport, emptyValue, expose, move, groups, connectionProblem, unique, workflowDescription, nodeName, objectFields, reveal, cardGeometry, fileInput, fileLabel, fileValue, copy, paste, clipboard, shortcut, tip, created, extend, place, neighbour, stepLabel } from './model';
import { call, op } from './client';
import { Duration, Value } from './Value';
import { Icon } from './Icon';

export function useReply(operation, args, receive, fail, interval = 0) {
  useEffect(() => {
    if (!operation) return;
    let current = true, stream, timer;
    fail('');
    const read = async () => {
      stream = call(operation, ...args);
      try { for await (const value of stream) if (current) receive(value); }
      catch (error) { if (current) fail(error.message); }
      if (current && interval) timer = setTimeout(read, interval);
    };
    read();
    return () => { current = false; clearTimeout(timer); stream.return(); };
  }, [operation, ...args, receive, fail, interval]);
}

export function useProposal(workflow, onEdit, scope = '(inline)', revision = '') {
  const [notice, setNotice] = useState(null), latest = useRef({ workflow, onEdit, revision }), connecting = useRef(0);
  latest.current = { workflow, onEdit, revision };
  useEffect(() => () => { connecting.current++; }, []);
  useEffect(() => { if (notice && !notice.checking) { const timer = setTimeout(() => setNotice(null), 6000); return () => clearTimeout(timer); } }, [notice]);
  const propose = async (build, rescue) => {
    const attempt = ++connecting.current, before = latest.current.workflow, startRevision = latest.current.revision, tries = [].concat(build(before));
    const edit = next => latest.current.onEdit(current => ({ ...next, view: next.view === before.view ? current.view : next.view }));
    let next, reason;
    const show = (message, checking = false) => setNotice({ path: !rescue && next?.path && handle(next.socket || next.path), message, checking });
    const stale = () => {
      if (attempt !== connecting.current) return true;
      if (content(before) === content(latest.current.workflow) && latest.current.revision === startRevision) return false;
      show(latest.current.revision !== startRevision ? 'The project changed; try again.' : 'The workflow changed; try again.');
      return true;
    };
    for (next of tries) {
      show('Checking change…', true);
      try {
        for await (const report of call(op.check, JSON.parse(content(next.workflow)))) {
          if (stale()) return;
          const problem = connectionProblem(report, next.path, scope);
          if (problem) { reason ??= problem.message; show(problem.message); }
          else { setNotice(null); edit(next.workflow); return true; }
        }
      } catch (error) { if (attempt === connecting.current) show(error.message); return; }
      if (stale()) return;
    }
    if (stale()) return;
    if (rescue) { const { workflow, message } = rescue(reason, tries[0]); edit(workflow); setNotice({ message }); return false; }
  };
  return [notice, propose, message => setNotice({ message }), () => { connecting.current++; setNotice(null); }];
}

export const press = action => { document.activeElement?.blur(); requestAnimationFrame(action); };

const watchers = new Set(), watch = watcher => { watchers.add(watcher); return () => watchers.delete(watcher); };
export const owner = () => [...document.querySelectorAll('dialog[open]')].at(-1) ?? null;
export const ownsPage = () => !owner() || !!owner().querySelector('.canvas-layout[data-editable]');

export function useShortcuts(handlers, own) {
  useEffect(() => {
    const key = event => {
      if (event.defaultPrevented || own && !own()) return;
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
  return createPortal(<dialog ref={ref} className={className} aria-label={label} closedby={closedby} onClick={event => event.stopPropagation()} onDragOver={event => event.stopPropagation()} onDrop={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); onClose(); }}>{children}</dialog>, document.body);
}

export function DiagnosticAction({ message, onSecrets, onPlugins }) {
  const target = message ? diagnosticAction(message) : undefined;
  if (target === 'Secrets' && onSecrets) return <button type="button" className="quiet diagnostic-action" onClick={onSecrets}>Open Secrets</button>;
  if (target === 'Plugins' && onPlugins) return <button type="button" className="quiet diagnostic-action" onClick={onPlugins}>Open Plugins</button>;
  return null;
}

function InlineEditor({ workflow, onEdit, catalog, onOpen, onSave, onUse, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', trail = ['Workflow'], label, children }) {
  const [opened, open] = useState(false), latest = useRef(workflow);
  latest.current = workflow;
  return <><button type="button" className="open-box nodrag" onClick={() => open(true)}>Open · Steps: {Object.keys(workflow.steps || {}).length}</button>
    {opened && <Dialog className="box-editor" label="Inline workflow" onClose={() => open(false)}>
      <div className="toolbar"><nav aria-label="Workflow path">{trail.join(' › ')} › <strong aria-current="page">{label}</strong></nav>
        {onSave && <button type="button" onClick={() => onSave(() => latest.current, async name => { const accepted = await onUse(name); open(false); return accepted; })}>Save as</button>}
        <button type="button" title={tip('close', 'Back')} onClick={() => open(false)}>Back</button></div>
      {children}<Canvas workflow={workflow} catalog={catalog} onEdit={onEdit} onOpen={onOpen} onSave={onSave} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} onManageSecrets={onManageSecrets && (() => { open(false); onManageSecrets(); })} onOpenPlugins={onOpenPlugins && (() => { open(false); onOpenPlugins(); })} onCatalogChanged={onCatalogChanged} trail={[...trail, label]} />
    </Dialog>}
  </>;
}

const nodeMime = 'application/x-inode-node';

export function NodeList({ catalog, onAdd, onOpen, opening }) {
  const [search, setSearch] = useState('');
  const [detail, showDetail] = useState(null);
  const [described, setDescribed] = useState(null);
  const [error, setError] = useState('');
  useReply(detail && op.show, [detail?.name], setDescribed, setError);
  const info = described?.name === detail?.name ? described : detail;
  return <aside className="catalog" onMouseLeave={() => showDetail(null)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) showDetail(null); }}>
    <h2>Nodes</h2><input aria-label="Find a node" placeholder="Find a node…" value={search} onChange={event => setSearch(event.target.value)}
      onKeyDown={event => {
        const first = groups(catalog, search)[0]?.[1][0];
        if (event.key === 'Enter' && first && onAdd && !event.nativeEvent.isComposing && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) { event.preventDefault(); onAdd(first.name); }
        if (event.key === 'Escape') { event.preventDefault(); event.currentTarget.blur(); }
      }} />
    <p>{onAdd ? 'Click a node to add a step, or drag it onto the canvas or a box.' : 'Inspect a node’s inputs and outputs here, or open a workflow to edit it.'}</p>
    <div className="node-list">{groups(catalog, search).map(([group, nodes]) => <section key={group}><h3>{group}</h3>{nodes.map(node =>
      <div className="node-entry" key={node.name} onMouseEnter={() => showDetail(node)} onFocus={() => showDetail(node)}>
        <button type="button" className="node-add" disabled={!onAdd} title={'Add a step using ' + node.name} draggable={!!onAdd}
          onDragStart={event => { event.dataTransfer.setData(nodeMime, node.name); event.dataTransfer.effectAllowed = 'copy'; showDetail(null); }} onClick={() => onAdd(node.name)}>
          <strong>{node.name}</strong><small>{node.doc}</small>
        </button>
        {node.workflow && node.version && onOpen && <button className="quiet node-open" disabled={opening} onClick={() => onOpen(node.name)}>Open</button>}
      </div>)}</section>)}</div>
    {detail && <div className="node-detail" role="tooltip"><strong>{detail.name}</strong><p>{detail.doc}</p>
      {['inputs', 'outputs'].map(key => <div key={key}><h4>{key === 'inputs' ? 'Inputs' : 'Outputs'}</h4>
        {Object.entries(info[key] || {}).map(([name, port]) => <div key={name}>{name}<small>{type(port)}</small></div>)}
        {!Object.keys(info[key] || {}).length && <small>{info === detail && detail.workflow ? 'Checking…' : 'None'}</small>}
      </div>)}
      {error && <p className="problem">{error}</p>}
    </div>}
  </aside>;
}

function FieldLabel({ label, port, actions }) {
  return <div className="field-label nodrag" tabIndex={actions ? 0 : undefined}><span title={String(label)}>{label}</span><small>{type(port)}{port.optional && ' · optional'}</small>{actions}</div>;
}

export function Field({ label, port = {}, value, onChange, catalog = [], path = [], socket, descriptions = {}, issues = [], references = true, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', propose, trail, children, item = false, placeholder, required = false, closed = false }) {
  const shape = kind(port);
  const json = !['text', 'secret', 'number', 'bool', 'node', 'file'].includes(shape);
  const fallback = port?.default;
  const shownValue = value === undefined ? fallback : value;
  const structured = shape === 'object' && port.fields && (shownValue === undefined || shownValue !== null && typeof shownValue === 'object' && !Array.isArray(shownValue))
    || shape === 'list' && kind(port.item) !== 'any' && port.item && (shownValue === undefined || Array.isArray(shownValue));
  const controlKind = box(port) ? 'box' : structured ? 'structured' : shape === 'secret' ? 'secret' : json ? 'json' : shape === 'bool' ? 'bool' : shape === 'number' ? 'number' : shape === 'file' ? 'file' : 'text';
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);
  const draftShapeRef = useRef(shape);
  const draftControlRef = useRef(controlKind);
  const activeDraftRef = useRef('');
  const hadDraftRef = useRef(false);
  const draftTextRef = useRef('');
  const draftErrorRef = useRef('');
  const draftPathRef = useRef(path);
  draftPathRef.current = path;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const draftId = onDraftChange && path.length ? (draftPrefix ? draftPrefix + ':' : '') + handle(path) : '';
  const rootPath = draftPrefix ? parseHandle(draftPrefix.split('/')[0]) : path;
  const rootStep = rootPath[0] === 'steps' ? String(rootPath[1]) : '';
  const rootInput = rootPath[0] === 'inputs' ? String(rootPath[1]) : '';
  const rootOutput = rootPath[0] === 'outputs' ? String(rootPath[1]) : '';
  const [secrets, setSecrets] = useState([]);
  const control = useRef(null);
  const shown = references && typeof shownValue === 'string' && shownValue.startsWith('==') ? shownValue.slice(1) : shownValue;
  const text = shown === undefined || shape === 'file' && fileValue(shown) ? '' : json ? JSON.stringify(shown, null, 2) : String(shown);
  const receiveSecrets = useCallback(list => setSecrets(list), [revision]);
  useReply(shape === 'secret' && onChange && !closed && op['secret list'], [], receiveSecrets, setError);
  useEffect(() => () => {
    if (editingRef.current && activeDraftRef.current) {
      onDraftChangeRef.current?.(activeDraftRef.current, prev => prev ? { ...prev, detached: true } : null);
    }
    editingRef.current = false;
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
  const clear = (value !== undefined || error) && <button type="button" className="quiet clear" aria-label={item ? 'Remove item' : undefined} title={item ? 'Remove item' : 'Clear input'} onClick={() => {
    editingRef.current = false;
    if (activeDraftRef.current) { onDraftChangeRef.current?.(activeDraftRef.current, null); activeDraftRef.current = ''; }
    hadDraftRef.current = false; draftTextRef.current = ''; draftErrorRef.current = '';
    setEditing(false); setError(''); control.current?.setCustomValidity(''); onChange(undefined);
  }}>{item ? <Icon name="close" /> : shape === 'list' ? 'Clear list' : 'Clear'}</button>;
  const drop = {
    onDragOver: event => { if (box(port) && event.dataTransfer.types.includes(nodeMime)) { event.preventDefault(); event.stopPropagation(); } },
    onDrop: event => { if (box(port) && event.dataTransfer.getData(nodeMime)) { event.preventDefault(); event.stopPropagation(); onChange({ use: event.dataTransfer.getData(nodeMime) }); } },
  };
  const actions = <div className="field-actions">{children}
    {shownValue === undefined && (shape === 'text' || structured && (shape === 'list' || !Object.keys(port.fields).length)) &&
      <button type="button" className="quiet" onClick={() => onChange(emptyValue(port))}>Use empty {shape}</button>}
    {clear}
  </div>;
  const tools = label === undefined && actions;
  const frame = field => label === undefined ? field : <div className="field-entry"><FieldLabel label={label} port={port} actions={actions} />{field}</div>;
  const socketHandle = socket?.(path, port, closed || !onChange || !structured && !box(port));
  if (closed) return <div className={'field summary' + (references && reference(shownValue) ? ' linked' : '')} {...drop}>
    {socketHandle}<Value value={onChange ? shown : value} port={port} compact />
  </div>;
  if (references && reference(shownValue)) return frame(<div className={'field linked ' + (box(port) ? 'box' : '')} {...drop}>{socketHandle}<code>{shownValue}</code>{tools}</div>);
  const child = (path, item, data, change, childSocket, props = {}) => <Field port={item} value={data} onChange={change} catalog={catalog}
    path={path} socket={childSocket} descriptions={descriptions} references={references} onOpen={onOpen} onSave={onSave} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} propose={propose} trail={trail} {...props} />;
  if (box(port)) {
    const asStep = value => typeof value === 'string' ? { use: value } : value;
    const step = asStep(shownValue);
    const inline = step?.use && typeof step.use === 'object';
    const edit = (next, group) => onChange(current => set(asStep(current ?? shownValue), ['use'], next), group);
    const fields = childSocket => Object.entries({ ...nodeInputs(step.use, step.in, catalog), ...descriptions[JSON.stringify(path)]?.inputs }).map(([name, port]) => <div className="port" key={name}>
      {child([...path, 'in', name], port, step.in?.[name], (next, group) => onChange(current => set(asStep(current ?? shownValue), ['in', name], next), group), childSocket, { label: name, placeholder: 'Given when the box is called' })}
    </div>);
    return frame(<div className="box nodrag" {...drop}>
      {socketHandle}<div className="box-title">Box</div>
      <select aria-label="Node in box" required={required} value={inline ? 'inline' : step?.use ? 'node:' + step.use : ''} onChange={event => onChange({
        use: event.target.value === 'inline' ? { inputs: {}, steps: {}, outputs: {} } : event.target.value.slice(5),
      })}>
        <option value="" disabled>{placeholder || 'Choose a node'}</option><option value="inline">Inline workflow</option>{catalog.map(node => <option key={node.name} value={'node:' + node.name}>{node.name}</option>)}
      </select>
      {step?.use && <div className="box-inputs">{fields(socket)}</div>}
      {inline && <InlineEditor workflow={step.use} catalog={catalog} onEdit={edit} onOpen={onOpen} onSave={onSave} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={(draftPrefix ? draftPrefix + '/' : '') + handle(path)} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} onUse={name => propose(current => ({ workflow: set(current, [...path, 'use'], name) }))} trail={trail} label={[path[1], path.at(-1)].filter(Boolean).join(' · ') || 'Box'}>
          {issues.length > 0 && <div className="report"><Messages items={issues} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} /></div>}
          {Object.keys(step.use.inputs || {}).length > 0 && <details className="box-captures"><summary>Box inputs</summary>{fields()}</details>}
      </InlineEditor>}
      {tools}
      {error && <p className="problem">{error}</p>}
    </div>);
  }
  if (structured) {
    const list = shape === 'list';
    const values = shownValue || (list ? [] : {});
    const entries = list ? values.map((_, i) => [i, port.item]) : Object.entries(port.fields);
    return frame(<div className="field-fields nodrag">{socketHandle}
      {shownValue === undefined && placeholder && <small>{placeholder}</small>}
      {entries.map(([name, item]) => <div className={'field-row ' + (list ? 'list-item' : '')} key={name}>
      {child([...path, String(name)], item, values[name], (next, group) => onChange(current => set(current ?? values, [name], next), group), socket, { label: list ? undefined : name, item: list, children: list && <>
        <button type="button" aria-label="Move item up" title="Move item up" disabled={name === 0} onClick={() => onChange(current => move(current ?? values, name, name - 1))}><Icon name="up" /></button>
        <button type="button" aria-label="Move item down" title="Move item down" disabled={name === values.length - 1} onClick={() => onChange(current => move(current ?? values, name, name + 1))}><Icon name="down" /></button>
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
        if (JSON.stringify(value) !== JSON.stringify(shownValue)) onChange(value);
      }
    },
    onKeyDown: event => {
      if (!json && event.key === 'Enter') event.currentTarget.blur();
    },
  };
  return frame(<div className="field nodrag">{socketHandle}
    {shape === 'file' && fileValue(shown) && <small>{fileLabel(shown)}</small>}
    {shape === 'secret' ? <>{<select aria-label="Secret name" required={required} value={shown ?? ''} onChange={event => onChange(references && event.target.value.startsWith('=') ? '=' + event.target.value : event.target.value)}>
      <option value="" disabled>{placeholder || 'Choose a secret'}</option>
      {[...new Set([...(shown ? [shown] : []), ...secrets])].map(name => <option key={name}>{name}</option>)}
    </select>}{onManageSecrets && <button type="button" className="quiet manage-secrets" onClick={onManageSecrets}>{secrets.length ? 'Manage secrets' : 'No secrets yet · Manage secrets'}</button>}</> : json ? <textarea {...entry} aria-label="JSON value" placeholder={placeholder} spellCheck="false" /> :
      shape === 'bool' ? <select aria-label="bool value" required={required} value={shown === undefined ? '' : String(shown)}
        onChange={event => onChange(event.target.value === 'true')}><option value="" disabled>{placeholder || 'Choose true or false'}</option><option value="true">True</option><option value="false">False</option></select> :
      <input {...entry} aria-label={shape + ' value'} type={shape === 'number' ? 'number' : 'text'} step={shape === 'number' ? 'any' : undefined}
        placeholder={shape === 'file' ? fileValue(shown) ? 'Replace with a path' : 'Path on this machine' : fallback === undefined ? placeholder || 'Not filled' : String(fallback)} />}
    {value === undefined && fallback !== undefined && <small>Default</small>}
    {tools}{error && <p className="problem">{error}</p>}
  </div>);
}

export function Messages({ items, onSecrets, onPlugins }) {
  return items.map((problem, i) => <p className="problem" key={i}>{problem.input && <strong>{problem.input}: </strong>}{problem.message}<DiagnosticAction message={problem.message} onSecrets={onSecrets} onPlugins={onPlugins} /></p>);
}

function Step({ id, data, width, height }) {
  const { kind, name, step, info, ports, inputs, outputs, record, stepResult, workflow, catalog, edit, report, scope, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision, drafts, onDraftChange, draftPrefix, onRunPart, runningPart, trail, notice, propose, pendingSource, wire, open, active, focus, choose, remove, ensureVisible, fresh } = data;
  const card = useRef(null), update = useUpdateNodeInternals();
  useEffect(() => { update(id); }, [id, workflow, record, report, open, update]);
  useLayoutEffect(() => { if (active) ensureVisible(card.current.querySelector(':focus') || card.current); }, [active, width, height, ensureVisible]);
  useEffect(() => {
    if (!open || !fresh) return;
    const slot = focus && focus !== 'name' && card.current.querySelector('[data-port=' + JSON.stringify(handle(focus)) + ']');
    const control = focus === 'name' ? card.current.querySelector('[aria-label="Step name"]') : slot?.querySelector('input, textarea, select') || slot?.querySelector('.field-label, button');
    (control || card.current).focus({ preventScroll: true });
    if (focus === 'name') control?.select();
    ensureVisible(control || card.current);
  }, [open, focus, ensureVisible, fresh]);
  const where = kind === 'step' ? scope + '/' + name : scope;
  const at = input => edit ? problems(report, where, input) : [];
  const message = path => notice?.path === handle(path) && <span className="socket-message" role="alert">{notice.message}</span>;
  const target = (path, port, flat = true) => <>
    <Handle type="target" position={Position.Left} data-type={port?.kind} id={handle(path)} title={edit ? 'Connect an output here, or drop a line on empty canvas to add a step' : undefined} isConnectable={!!edit && !notice?.checking}
      onClickCapture={event => { if (pendingSource) { event.stopPropagation(); wire(pendingSource, path); } }} />
    {/* After the visible socket: at equal distance the nearest-handle search takes the first one in document order. */}
    {flat && report.references.filter(ref => ref.path.length > path.length && path.every((part, i) => ref.path[i] === part)).map(ref =>
      <Handle key={handle(ref.path)} type="target" position={Position.Left} id={handle(ref.path)} isConnectable={false} style={{ visibility: 'hidden' }} />)}
    {message(path)}
  </>;
  const source = (path, port) => <><Handle type="source" position={Position.Right} data-type={port?.kind} id={handle(path)} title={edit ? 'Connect this output to an input, or drop a line on empty canvas to add a step' : undefined} isConnectable={!!edit && !notice?.checking && !pendingSource} />{message(path)}</>;
  const field = (port, value, path, children) => <div className="field-slot" data-port={handle(path)}><Field label={kind === 'step' ? path[3] : 'Value'} closed={!open} references={!record} port={port} value={value} onChange={edit && ((next, group) => edit(current => set(current, path, next), group))} catalog={catalog} path={path} socket={target} descriptions={report.nodes} onOpen={onOpen} onSave={onSave} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} propose={propose} trail={trail}
    issues={at(path.slice(kind === 'step' ? 3 : 0).join('.'))} children={children} /></div>;
  const click = path => event => { if (edit && !open && !event.shiftKey && !event.target.closest('.react-flow__handle')) { event.stopPropagation(); choose({ ids: [id], field: path }); } };
  const issues = kind === 'step' ? at() : Object.keys(ports).flatMap(key => at(kind === 'inputs' ? key : 'outputs.' + key));
  const ordered = step?.after?.length || Object.values(workflow.steps || {}).some(other => other.after?.includes(name));
  const title = kind === 'step' ? name : kind === 'inputs' ? 'Inputs' : 'Outputs';
  const shownRecord = record || stepResult;
  const problem = shownRecord?.error || at('use').map(problem => problem.message).join('\n');
  const stateClass = kind === 'step' ? (record?.state || stepResult?.state || '') : '';
  return <article ref={card} tabIndex={-1} title={problem || undefined} data-after={!!ordered} data-state={shownRecord?.state} className={'step ' + (open ? 'open ' : 'closed ') + stateClass + (issues.length ? ' has-problem' : '')}>
    <header>{open && kind === 'step' && focus === 'name' ?
      <Named label="Step name" name={name} names={Object.keys(workflow.steps)} onChange={edit && fresh && (next => {
        if (choose({ ids: [handle(['steps', next])] }) && next !== name) edit(current => rename(current, 'steps', { [name]: next }, report));
      })} /> : <strong title={problem || (edit && kind === 'step' ? tip('rename', name + ' · double-click to rename') : title)} onDoubleClick={() => edit && kind === 'step' && choose({ ids: [id], field: 'name' })}>{title}</strong>}
      {open && kind === 'step' && onRunPart && <button type="button" className="quiet nodrag run-part" disabled={runningPart} title="Run workflow up to this step" onClick={event => { event.stopPropagation(); press(() => onRunPart(name)); }}>Run to here</button>}
      {open && kind === 'step' && <button className="quiet nodrag" aria-label="Delete step" title={tip('delete', 'Delete step')} onClick={remove}><Icon name="delete" /></button>}{kind === 'step' && shownRecord && <span className="step-status"><span className={'state ' + shownRecord.state}>{shownRecord.state}</span>{record && <Duration record={shownRecord} />}</span>}</header>
    <div className="step-body">
    {kind === 'step' ? <>
      <div className="node-name"><span title={nodeName(step.use)}>{nodeName(step.use)}</span><span className="after-source" title={edit ? 'Connect to after' : undefined}>{source([name])}</span>
        <span className="after-target" title={edit ? 'Run after another step' : undefined}>{target(['steps', name, 'after'])}</span></div>
      {open && <p className="node-doc">{info.doc}</p>}
      {open && typeof step.use === 'object' && <InlineEditor workflow={step.use} onEdit={(next, group) => edit(current => set(current, ['steps', name, 'use'], next), group)} catalog={catalog} onOpen={onOpen} onSave={onSave} revision={revision} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={(draftPrefix ? draftPrefix + '/' : '') + handle(['steps', name])} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} onCatalogChanged={onCatalogChanged} onUse={next => propose(current => ({ workflow: set(current, ['steps', name, 'use'], next) }))} trail={trail} label={name} />}
      {Object.entries(inputs).map(([key, port]) => <div className={'port ' + (at(key).length ? 'has-problem' : '')} key={key} title={at(key).map(problem => problem.message).join('\n') || type(port)} onClickCapture={click(['steps', name, 'in', key])}>
        {!open && <label>{key}{at(key).length > 0 && <span className="problem-mark">!</span>}</label>}
        {field(port, record ? record.inputs?.[key] : step.in?.[key], ['steps', name, 'in', key], edit && open && <button className="quiet expose" disabled={notice?.checking} onClick={() => propose(current => ({ workflow: expose(current, 'inputs', name, key, port), path: ['steps', name, 'in', key] }))}>Ask for this when run</button>)}
        {open && <Messages items={at(key)} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
      </div>)}
      {open && <Messages items={at('after')} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
      <div className="outputs">{Object.entries(outputs).flatMap(([key, port]) => [
        <div className="port output field-entry" key={key} data-port={handle(['outputs', key])} onClickCapture={click(['outputs', key])}>
          {open ? <FieldLabel label={key} port={port} actions={edit && <div className="field-actions"><button className="quiet expose" disabled={notice?.checking} onClick={() => propose(current => ({ workflow: expose(current, 'outputs', name, key), path: ['outputs', unique(current.outputs, key)], socket: [name, key] }))}>Give this back</button></div>} /> : <span>{key}</span>}{source([name, key], port)}
          <div className="field-slot">{!open && shownRecord?.outputs && Object.hasOwn(shownRecord.outputs, key) && <Value value={shownRecord.outputs[key]} port={port} compact />}</div>
        </div>,
        ...objectFields(port).map(([sub, subPort]) => <div className="port output sub-port" key={key + '.' + sub} title={type(subPort)}>
          {open ? <FieldLabel label={sub} port={subPort} /> : <span>{sub}</span>}{source([name, key, sub], subPort)}
        </div>),
      ])}</div>
    </> : <div className={kind === 'outputs' ? 'outputs' : undefined}>{Object.entries(ports).flatMap(([key, port]) => [
      <div className={'port ' + (kind === 'inputs' ? 'output' : '')} key={key} title={kind === 'inputs' && record?.source?.inputs[key] ? 'Copied from =' + record.source.inputs[key].join('.') : undefined} data-type={kind === 'outputs' ? workflowDescription(report)?.outputs?.[key]?.kind : undefined} onClickCapture={click(kind === 'inputs' ? ['inputs', key, 'default'] : ['outputs', key])}>
        {open ? <>
          <div className="row"><Named name={key} names={Object.keys(workflow[kind])} onChange={fresh && (next => { if (next !== key && choose({ ids: [id] })) edit(current => rename(current, kind, { [key]: next }, report)); })} />
            <button className="nodrag" aria-label="Delete" title="Delete" onClick={() => edit(current => set(current, [kind, key], undefined))}><Icon name="delete" /></button></div>
          {kind === 'inputs' && <label>Type<Named label="Input type" name={type(port)} onChange={next => edit(current => set(current, ['inputs', key], declaration => typeof declaration === 'object' ? { ...declaration, type: next } : next))} /></label>}
        </> : <span>{key}</span>}
        {kind === 'inputs' ? <>{source(['inputs', key], port)}<div className="field-slot" data-port={handle(['inputs', key, 'default'])}>
          <Field label="Default" closed={!open} port={port} value={record ? record.inputs?.[key] : workflow.inputs?.[key]?.default} onChange={edit && ((next, group) => edit(current => set(current, ['inputs', key], declaration => next === undefined ? { type: type(declaration) } : { type: type(declaration), default: set(declaration?.default, [], next) }), group))} catalog={catalog} path={['inputs', key, 'default']} drafts={drafts} onDraftChange={onDraftChange} draftPrefix={draftPrefix} onManageSecrets={onManageSecrets} onOpenPlugins={onOpenPlugins} revision={revision} references={false} />
        </div></> : record ? <>{target(['outputs', key])}<Value value={record.outputs?.[key]} port={workflowDescription(report)?.outputs?.[key]} compact /></> : field('any', port, ['outputs', key])}
        {open && <Messages items={at(kind === 'inputs' ? key : 'outputs.' + key)} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />}
      </div>,
      ...(kind === 'inputs' ? objectFields(port).map(([sub, subPort]) => <div className="port output sub-port" key={key + '.' + sub} title={type(subPort)}>
        {open ? <FieldLabel label={sub} port={subPort} /> : <span>{sub}</span>}{source(['inputs', key, sub], subPort)}
      </div>) : []),
    ])}{open && <button className="add-port nodrag" onClick={() => edit(current => set(current, [kind, unique(current[kind], 'value')], kind === 'inputs' ? 'text' : ''))}><Icon name="add" />Add {kind === 'inputs' ? 'input' : 'output'}</button>}</div>}
    </div>
  </article>;
}
const nodeTypes = { step: Step };
const cardStyle = Object.fromEntries(Object.entries(cardGeometry).map(([name, value]) => ['--card-' + name, value + 'px']));
const minZoom = 0.15, maxZoom = 1.5;
const fitted = (nodes, width, height) => getViewportForBounds(getNodesBounds(nodes), width, height, minZoom, 1, 0.02);

function Fit({ ready, nodes, width, height }) {
  const done = useRef(false);
  const { setViewport } = useReactFlow();
  useEffect(() => {
    if (!done.current && ready && width && height) {
      done.current = true;
      setViewport(fitted(nodes, width, height));
    }
  }, [ready, nodes, width, height, setViewport]);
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

function QuickAdd({ at, catalog, busy, active, onChoose, onClose }) {
  const [search, setSearch] = useState(''), [index, setIndex] = useState(0), panel = useRef(null), id = useId();
  const view = useStore(state => state.transform), width = useStore(state => state.width), height = useStore(state => state.height);
  const nodes = groups(catalog, search).flatMap(([, nodes]) => nodes), current = Math.min(index, nodes.length - 1);
  useEffect(() => { document.getElementById(id + current)?.scrollIntoView({ block: 'nearest' }); }, [id, current, search, catalog]);
  useEffect(() => {
    const down = event => { if (active && !panel.current.contains(event.target)) onClose(); };
    const key = event => { if (active && event.key === 'Escape' && !event.isComposing) { event.preventDefault(); onClose(); } };
    document.addEventListener('pointerdown', down, true); document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); };
  });
  return <div className="quick" ref={panel} style={place(at, { x: view[0], y: view[1], zoom: view[2] }, width, height)} aria-busy={busy}>
    <input autoFocus role="combobox" aria-label="Add a step" aria-expanded="true" aria-controls={id} aria-activedescendant={nodes.length ? id + current : undefined} placeholder="Find a node…" value={search}
      onChange={event => { setSearch(event.target.value); setIndex(0); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) { event.stopPropagation(); return; }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setIndex((current + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % (nodes.length || 1)); }
        if (event.key === 'Enter' && nodes[current] && !busy && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) { event.preventDefault(); onChoose(nodes[current].name); }
      }} />
    <div role="listbox" id={id}>{nodes.map((node, i) => <div role="option" id={id + i} key={node.name} aria-selected={i === current} onClick={() => !busy && onChoose(node.name)}>
      <strong>{node.name}</strong><small>{node.doc}</small></div>)}</div>
  </div>;
}

export function Canvas(props) {
  return <ReactFlowProvider><CanvasView {...props} /></ReactFlowProvider>;
}

function CanvasView({ workflow, catalog, onEdit, record, stepRun, onDismissStepRun, onOpenRun, onRunPart, runningPart, onManageSecrets, onOpenPlugins, onCatalogChanged, revision = '', drafts, onDraftChange, draftPrefix = '', onFrom, onCall, onOpen, onSave, opening, onCheck, onUse, pendingSource, onConnected, scope = '(inline)', trail = ['Workflow'] }) {
  const [selected, select] = useState({ ids: [] });
  const selecting = useStore(state => state.userSelectionActive);
  const selectedId = !selecting && selected.ids.length === 1 ? selected.ids[0] : undefined;
  const [fitRequest, requestFit] = useState(0), [popup, setPopup] = useState(null), [extracting, setExtracting] = useState(null);
  const [notice, propose, tell, cancel] = useProposal(workflow, onEdit, scope, revision);
  const canvas = useRef(null), frame = useRef(null), drag = useRef({}), latest = useRef({ workflow, onEdit });
  latest.current = { workflow, onEdit };
  const flow = useReactFlow();
  const [checked, setChecked] = useState({ document: null, revision: '', report: emptyReport });
  const [error, setError] = useState('');
  const key = content(workflow);
  const definition = useMemo(() => JSON.parse(key), [key]);
  const receive = useCallback(report => { const result = { document: key, revision, report }; setChecked(result); onCheck?.(result); }, [key, revision, onCheck]);
  const fail = useCallback(error => { setError(error); if (error) onCheck?.({ document: key, revision, report: emptyReport, error }); }, [key, revision, onCheck]);
  useReply(op.check, [definition], receive, fail);
  const report = checked.report;
  const fresh = checked.document === key && checked.revision === revision;
  const id = useId();
  const records = record?.workflow ? record.steps || {} : record ? { node: record } : {};
  const width = useStore(state => state.width);
  const sizes = useStore(state => Object.fromEntries([...state.nodeLookup].map(([id, node]) => [id, node.measured])),
    (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(id => a[id]?.width === b[id]?.width && a[id]?.height === b[id]?.height));
  const height = useStore(state => state.height);
  const radius = useStore(state => Math.round(24 / state.transform[2]));
  const derived = graph(workflow, catalog, record, report, scope, width);
  const ensureVisible = useCallback(element => {
    const shift = reveal(element.getBoundingClientRect(), canvas.current.querySelector('.drawing').getBoundingClientRect());
    if (shift.x || shift.y) { const view = flow.getViewport(); flow.setViewport({ ...view, x: view.x + shift.x, y: view.y + shift.y }); }
  }, [flow]);
  const choose = choice => {
    document.activeElement?.blur();
    const invalid = canvas.current.querySelector('.step.open :invalid');
    if (invalid) { invalid.reportValidity(); return false; }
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
  useEffect(() => { select({ ids: [] }); }, [record?.id]);
  const failed = Object.keys(records).find(name => records[name].state === 'failed');
  useEffect(() => {
    if (failed) select({ ids: [handle(['steps', failed])] });
  }, [failed, record?.state]);
  const selection = selectedId ? parseHandle(selectedId) : [];
  const names = selected.ids.map(parseHandle).filter(path => path[0] === 'steps' && path.length === 2 && workflow.steps?.[path[1]]).map(path => path[1]);
  const name = selection[0] === 'steps' && selection.length === 2 ? selection[1] : '';
  const step = workflow.steps?.[name];
  const child = records[name];
  const boundary = selection.length === 1 ? selection[0] : '';
  const remove = () => { onEdit(current => selected.ids.map(parseHandle).filter(path => path.length > 1).reduce((next, path) => set(next, path, undefined), current)); select({ ids: [] }); };
  const grouping = !!onEdit && names.length >= 1 && fresh && !notice?.checking;
  const stepRecords = !record && stepRun?.record?.workflow ? stepRun.record.steps || {} : {};
  const failedStepRun = Object.keys(stepRecords).find(key => stepRecords[key]?.state === 'failed');
  const inspectedName = !record && stepRun ? (stepRecords[name] ? name : stepRun.record?.state === 'failed' && failedStepRun ? failedStepRun : stepRun.step && stepRecords[stepRun.step] ? stepRun.step : '') : '';
  const inspected = inspectedName ? stepRecords[inspectedName] : null;
  const stepRunStale = !!stepRun && stepRun.snapshot !== key;
  const stepRunTime = stepRun?.record && (stepRun.record.finished || stepRun.record.started || stepRun.record.created);
  const stepRunTimeLabel = stepRun?.record?.finished ? 'Finished ' : stepRun?.record?.started ? 'Started ' : stepRun?.record?.created ? 'Created ' : '';
  const stepRunOpen = !record && !!stepRun && (!!inspected || !!stepRun.error || stepRun.record?.state === 'running' || stepRun.record?.state === 'waiting' || stepRun.record?.state === 'failed');
  const wasStepRunOpen = useRef(false);
  useEffect(() => {
    const openedNow = stepRunOpen && !wasStepRunOpen.current;
    wasStepRunOpen.current = stepRunOpen;
    if (!openedNow || !selectedId) return;
    const frameId = requestAnimationFrame(() => {
      const element = canvas.current?.querySelector('.step.open')
        || (typeof CSS !== 'undefined' && CSS.escape ? canvas.current?.querySelector(`[data-id="${CSS.escape(selectedId)}"]`) : null);
      if (element) ensureVisible(element);
    });
    return () => cancelAnimationFrame(frameId);
  }, [stepRunOpen, selectedId, ensureVisible]);
  const pointer = useRef(null), active = useSyncExternalStore(watch, owner) === (canvas.current?.closest('dialog') ?? null), panning = useKeyPress(active ? 'Space' : null);
  const open = (client, from) => {
    const box = canvas.current.querySelector('.drawing').getBoundingClientRect();
    cancel(); setPopup({ at: flow.screenToFlowPosition(client ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 }), from });
  };
  const leave = () => { setPopup(null); canvas.current.querySelector('.react-flow').focus(); };
  const exists = from => !!flow.getInternalNode(from.nodeId)?.internals.handleBounds?.[from.type]?.some(dot => dot.id === from.id);
  const pick = async use => {
    const { at, from } = popup;
    if (from && !exists(from)) { leave(); return; }
    if (!from) { if (addStep(use, at)) leave(); return; }
    if (!choose({})) return;
    let added;
    const done = await propose(before => (added = extend(before, use, at, from, catalog, report)).tries, (reason, first) => ({
      workflow: added.workflow, message: 'Added ' + use + ' unconnected' + (first ? '. ' + first.port + ': ' + reason : ': no matching ports.') }));
    if (done !== undefined) { select({ ids: [handle(['steps', added.name])] }); leave(); }
  };
  useShortcuts({
    close: (event, typed) => { if (typed) event.target.blur(); else if (pendingSource) onConnected(); else if (selected.ids.length) choose({}); else return false; },
    walk: event => { const next = neighbour(derived.nodes.filter(node => node.data.kind === 'step'), selectedId, event.key); if (next) choose({ ids: [next] }); else return false; },
    delete: () => { if (onEdit && (names.length || derived.edges.some(edge => edge.id === selectedId))) remove(); else return false; },
    all: () => choose({ ids: Object.keys(workflow.steps || {}).map(id => handle(['steps', id])) }),
    rename: () => { if (onEdit && name) choose({ ids: [selectedId], field: 'name' }); else return false; },
    group: () => { if (grouping) makeNode(); else return false; },
    find: () => { if (onEdit) open(pointer.current); else return false; },
    zoomIn: () => flow.zoomIn(), zoomOut: () => flow.zoomOut(),
    fit: () => requestFit(value => value + 1),
    fitSelected: () => { const picked = derived.nodes.filter(node => selected.ids.includes(node.id)); if (picked.length) flow.setViewport(fitted(picked, width, height)); else return false; },
  }, () => active);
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
      if (!active || event.target.closest('input, textarea, select, [contenteditable]')) return;
      if (event.type === 'paste') {
        let clip;
        try { clip = onEdit && clipboard(event.clipboardData.getData('text/plain')); } catch (error) { tell(error.message); event.preventDefault(); return; }
        if (!clip) return;
        pasteSteps(clip, pointer.current && flow.screenToFlowPosition(pointer.current));
      } else {
        if (!names.length || !fresh || event.type === 'cut' && !onEdit) return;
        event.clipboardData.setData('text/plain', copy(workflow, names, report, Object.fromEntries(derived.nodes.map(node => [node.id, node.position]))));
        if (event.type === 'cut') remove();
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
  const addStep = (use, position) => {
    const next = add(workflow, use, position);
    const name = created(workflow, next);
    if (!choose({ ids: [handle(['steps', name])] })) return;
    onEdit(current => add(current, use, position));
    const node = graph(next, catalog, record, report, scope, width).nodes.find(node => node.id === handle(['steps', name]));
    if (!position) flow.setCenter(node.position.x + node.measured.width / 2, node.position.y + node.measured.height / 2, { zoom: Math.min(flow.getZoom(), 1) });
    return true;
  };
  const wire = (source, target) => propose(current => {
    const boxInputs = resolveBoxInputs(catalog, report);
    let targetPort;
    if (target.length >= 5 && target[0] === 'steps' && target[2] === 'in') {
      const step = current.steps?.[String(target[1])], portName = String(target[3]);
      targetPort = step && (report.nodes[JSON.stringify(['steps', String(target[1])])]?.inputs?.[portName] || nodeInputs(step.use, step.in, catalog)[portName]);
    }
    return { workflow: connectAt(current, source, target, targetPort, false, boxInputs), path: target };
  }).then(accepted => { if (accepted) onConnected?.(); });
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
    event.preventDefault();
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
  const nodes = derived.nodes.map(node => ({ ...node, measured: sizes[node.id] || node.measured,
    style: { ...node.style, ...(onEdit && node.id === selectedId ? { width: cardGeometry.open, height: 'auto' } : {}) }, selected: selected.ids.includes(node.id), data: { ...node.data, stepResult: !record && node.data.kind === 'step' ? stepRecords[node.data.name] : undefined, workflow, catalog, edit: onEdit, report, scope, onOpen, onSave, onManageSecrets, onOpenPlugins, onCatalogChanged, revision, drafts, onDraftChange, draftPrefix, onRunPart, runningPart, trail, notice, propose, pendingSource, wire, fresh,
    active: node.id === selectedId, open: !!onEdit && node.id === selectedId, focus: selected.field, choose, remove, ensureVisible } }));
  return <div className="canvas-layout" ref={canvas} style={cardStyle} data-editable={onEdit ? '' : undefined}>
    {onOpen && <NodeList catalog={catalog} onAdd={onEdit && addStep} onOpen={onOpen} opening={opening} />}
    <div className="canvas-main">
    {!record && error && <p className="notice problem">{error}</p>}
    {notice && !notice.path && <p className="notice problem" role="alert">{notice.message}</p>}
    {pendingSource && <div className="notice use-value">Use <code>={pendingSource.join('.')}</code> · Choose an input to connect.<button title={tip('close', 'Cancel')} onClick={onConnected}>Cancel</button></div>}
    <div className="canvas">
      <div className="drawing" onPointerMove={event => { pointer.current = { x: event.clientX, y: event.clientY }; }} onPointerLeave={() => { pointer.current = null; }} onDragOver={event => { if (onEdit && event.dataTransfer.types.includes(nodeMime)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
        onDrop={event => { const name = event.dataTransfer.getData(nodeMime); if (onEdit && name) { event.preventDefault(); addStep(name, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })); } }}>
        <ReactFlow id={id} tabIndex={-1} nodes={nodes} edges={derived.edges.map(edge => ({ ...edge, selected: edge.id === selectedId }))} nodeTypes={nodeTypes} minZoom={minZoom} maxZoom={maxZoom} className={panning ? 'panning' : undefined} zoomOnDoubleClick={false} selectNodesOnDrag={false} ariaLabelConfig={{ 'controls.zoomIn.ariaLabel': tip('zoomIn', 'Zoom In'), 'controls.zoomOut.ariaLabel': tip('zoomOut', 'Zoom Out') }}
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
            const from = { type: fromHandle.type, path: parseHandle(fromHandle.id), nodeId: fromHandle.nodeId, id: fromHandle.id };
            if (onEdit && active && /^(pointer|mouse|touch)(up|end)$/.test(event.type) && !toHandle && hit?.matches('.react-flow__pane') && canvas.current.contains(hit) && exists(from)) open({ x, y }, from);
          }}
          onEdgeClick={(_, edge) => { if (onEdit) choose({ ids: [edge.id] }); }}>
          <Fit key={fitRequest + ':' + !!Object.keys(workflow.steps || {}).length} ready={fitRequest > 0 || fresh || !!error} nodes={derived.nodes} width={width} height={height} /><Background gap={22} size={1} />
          <Controls orientation="horizontal" showInteractive={false} showFitView={false}>
            <ControlButton className="react-flow__controls-fitview layout" title={tip('fit', 'Fit View')} aria-label="Fit View" onClick={() => requestFit(value => value + 1)}>Fit</ControlButton>
            {onEdit && <ControlButton className="layout" title="Tidy layout" disabled={!Object.keys(workflow.view?.positions || {}).length} onClick={() => { if (!choose({})) return; onEdit(current => set(current, ['view', 'positions'], undefined)); requestFit(value => value + 1); }}>Tidy</ControlButton>}
            {onEdit && names.length >= 1 && <ControlButton className="layout" title={tip('group')} disabled={!grouping} onClick={makeNode}>Make a node</ControlButton>}
            {onEdit && derived.edges.some(edge => edge.id === selectedId) && <ControlButton aria-label="Delete connection" title={tip('delete', 'Delete connection')} onClick={remove}><Icon name="delete" /></ControlButton>}
          </Controls>
        </ReactFlow>
        {onEdit && !Object.keys(workflow.steps || {}).length && <div className="empty-canvas">Click a node on the left or drag it onto the canvas to add a step, or press /.</div>}
      </div>
      {onEdit && popup && <QuickAdd at={popup.at} catalog={catalog} busy={!!notice?.checking} active={active} onChoose={pick} onClose={() => { cancel(); leave(); }} />}
      {record && selectedId && (step || boundary) && <aside className="inspector">
        <button className="quiet close" title={tip('close', 'Close')} onClick={() => select({ ids: [] })}><Icon name="close" />Close</button>
        {step ? <>
          <h3>{name}</h3><p className="inspector-node">{nodeName(step.use)}</p>
          {onFrom && <button onClick={() => onFrom(name)}>Run from here</button>}
          {child && <>
            <p><span className={'state ' + child.state}>{child.state}</span> <Duration record={child} /></p>{child.error && <p className="problem">{child.error}</p>}
            <h4>Received</h4><Value value={child.inputs ?? undefined} port={{ fields: derived.nodes.find(node => node.id === selectedId)?.data.inputs }} />
            <h4>Returned</h4><Value value={child.outputs ?? undefined} port={{ fields: derived.nodes.find(node => node.id === selectedId)?.data.outputs }} path={[name]} onUse={onUse} />
            {onCall && Object.entries(child.steps || {}).map(([key, call]) => <button className="call" key={key} onClick={() => onCall([...(record.workflow ? [name] : []), key])}>
              Call {key} · {call.node} · <span className={'state ' + call.state}>{call.state}</span> · <Duration record={call} />
            </button>)}
          </>}
        </> : <><h3>{boundary === 'inputs' ? 'Inputs' : 'Outputs'}</h3><Value value={record[boundary]} port={{ fields: workflowDescription(report)?.[boundary] }} /></>}
      </aside>}
      {stepRunOpen && <aside className="inspector step-result">
        <div className="step-result-head">
          <h3>{inspectedName || stepRun.step || 'Step Result'}</h3>
          {onDismissStepRun && <button type="button" className="quiet close" title="Dismiss" onClick={onDismissStepRun}><Icon name="close" />Dismiss</button>}
        </div>
        <div className="step-result-meta">
          <span className={'state ' + (inspected?.state || stepRun.record?.state || (stepRun.error ? 'failed' : 'running'))}>{inspected?.state || stepRun.record?.state || (stepRun.error ? 'failed' : 'running')}</span>
          {(inspected || stepRun.record) && <Duration record={inspected || stepRun.record} />}
          {stepRunStale && <span className="stale-badge">From earlier run</span>}
        </div>
        {(stepRun.id || stepRunTime) && <small>{stepRun.id && 'Run ' + stepRun.id}{stepRun.id && stepRunTime && ' · '}{stepRunTime && stepRunTimeLabel + new Date(stepRunTime).toLocaleString()}</small>}
        {(stepRun.error || inspected?.error || stepRun.record?.error) && <p className="problem">{stepRun.error || inspected?.error || stepRun.record?.error}<DiagnosticAction message={stepRun.error || inspected?.error || stepRun.record?.error} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} /></p>}
        {inspected ? <>
          <h4>Received</h4><Value value={inspected.inputs ?? undefined} port={{ fields: derived.nodes.find(node => node.id === handle(['steps', inspectedName]))?.data.inputs }} />
          <h4>Returned</h4><Value value={inspected.outputs ?? undefined} port={{ fields: derived.nodes.find(node => node.id === handle(['steps', inspectedName]))?.data.outputs }} path={[inspectedName]} onUse={onUse} />
        </> : !stepRun.error && <small>{stepRun.step ? 'Running up to ' + stepRun.step + '…' : 'Select a step that ran to inspect its result.'}</small>}
        <div className="row step-result-actions">
          {stepRun.id && onOpenRun && <button type="button" onClick={() => onOpenRun(stepRun.id)}>Open full run</button>}
        </div>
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
    {!record && <details className={'report ' + (report.problems.length ? 'has-problem' : '')} open={report.problems.length > 0}>
      <summary>{!fresh ? 'Checking… · ' : ''}{report.problems.length ? report.problems.length + ' problems' : 'Checked'}{report.unchecked.length ? ' · ' + report.unchecked.length + ' unchecked' : ''}</summary>
      {[...report.problems, ...report.unchecked].map((problem, i) => <p key={i} className={i < report.problems.length ? 'problem' : 'unchecked'}>
        {stepLabel(problem.step, scope)}, {problem.input}: {problem.message}<DiagnosticAction message={problem.message} onSecrets={onManageSecrets} onPlugins={onOpenPlugins} />
      </p>)}
    </details>}
    </div>
  </div>;
}
