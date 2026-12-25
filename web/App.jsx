import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Canvas, DiagnosticAction, Dialog, Field, hasUnwiredOutputs, owner, ownsPage, press, useReply, useShortcuts } from './Canvas';
import { call, op } from './client';
import { boundaryCards, parseBoundaryCard, content, emptyReport, formatPartError, handle, history, inputValues, isPartInputError, findShortcuts, keysText, runMessages, runTrail, runWorkflow, set, tip, type, upstreamInputs, upstreamSteps, workflowDescription } from './model';
import { When } from './When';
import { Secrets } from './Secrets';
import { Runs } from './Runs';
import { Duration, Value } from './Value';
import { Guide } from './Guide';
import { PluginInspection, Plugins, inspectSourceWith, invalidatePluginInspection, pluginChangeHandler } from './Plugins';
import { Icon } from './Icon';

function Source({ source, showRun, fail }) {
  const [record, setRecord] = useState(null);
  useReply(source && op['runs show'], [source?.run], setRecord, fail);
  return source && <div className="toolbar">Source run <button className="quiet" onClick={() => showRun(source.run)}>{source.run}</button>
    <span>Step {source.step}{record?.id === source.run && <> · finished {new Date(record.finished).toLocaleString()} ({Math.floor((Date.now() - new Date(record.finished)) / 1000)} seconds ago)</>}</span>
  </div>;
}

const empty = { inputs: {}, steps: {}, outputs: {} };
const editor = ':is(.canvas-layout[data-editable], .box-editor)';
const screens = ['Canvas', 'Runs', 'When', 'Plugins', 'Secrets'];

export function App() {
  const [catalog, setCatalog] = useState([]);
  const [edits, dispatch] = useReducer(history, { present: empty, past: [], future: [] });
  const workflow = edits.present;
  const setWorkflow = (value, group) => dispatch({ type: 'edit', value, group });
  const [opened, setOpened] = useState({ name: '', version: '', workflow: empty, key: 0 });
  const [record, setRecord] = useState(null);
  const [runId, setRunId] = useState('');
  const [inspectedNode, setInspectedNode] = useState(null);
  const [standaloneNode, setStandaloneNode] = useState(null);
  const [standaloneInputs, setStandaloneInputs] = useState({});
  const [availablePlugins, setAvailablePlugins] = useState([]);
  const [runPath, setRunPath] = useState([]);
  const [screen, setScreen] = useState('Canvas');
  const [guide, setGuide] = useState(null);
  const [help, setHelp] = useState({ tutorial: '', sources: [] });
  const [runFilter, setRunFilter] = useState('');
  const [installLog, setInstallLog] = useState('');
  const [pluginDraft, setPluginDraft] = useState(null);
  const [pluginChanges, setPluginChanges] = useState({});
  const [runInputs, setRunInputs] = useState({});
  const previousInputs = useRef({ key: opened.key, inputs: workflow.inputs, removed: new Set() });
  const [enterInputs, setEnterInputs] = useState(false);
  const [partTarget, setPartTarget] = useState(null);
  const [stepRun, setStepRun] = useState(null);
  const [checked, setChecked] = useState({ document: null, revision: '', report: emptyReport });
  const [revision, setRevision] = useState('');
  const [diskChange, setDiskChange] = useState(null);
  const [dismissedDiskVersion, setDismissedDiskVersion] = useState('');
  const [runError, setRunError] = useState('');
  const [runRequest, setRunRequest] = useState(null);
  const [fromEditor, setFromEditor] = useState(false);
  const [returnTo, setReturnTo] = useState(null);
  const [pendingSource, setPendingSource] = useState(null);
  const [preview, setPreview] = useState(null);
  const [returnRun, setReturnRun] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState([]);
  const [confirmation, setConfirmation] = useState(null);
  const confirmationRef = useRef(null);
  const [naming, setNaming] = useState(null);
  const [keys, setKeys] = useState(false);
  const [name, setName] = useState('');
  const [drafts, setDrafts] = useState({});
  const latest = useRef({ workflow, opened, report: emptyReport, drafts: {}, runInputs: {}, runDisabled: false }), saveButton = useRef(null), runButton = useRef(null), descriptionVisit = useRef({}), runSeq = useRef(0), docId = useRef(0), navSeq = useRef(0), catalogSeq = useRef(0), latestCatalog = useRef([]), catalogRetry = useRef(null), saveInFlight = useRef(false), mounted = useRef(true);
  const report = checked.report;
  const diskKey = item => item ? item.name + ':' + item.kind + ':' + item.version : '';
  const hasDiskConflict = !!diskChange && diskChange.name === opened.name;
  const diskBanner = hasDiskConflict && dismissedDiskVersion !== diskKey(diskChange) ? diskChange : null;
  const blockingDrafts = Object.entries(drafts).filter(([, entry]) => entry.detached || !!entry.error);
  const startingRun = pending.includes('run') || pending.includes('run part');
  const unsaved = JSON.stringify(workflow) !== JSON.stringify(opened.workflow) || Object.keys(drafts).length > 0;
  const trail = record ? runTrail(record, runPath) : [];
  const shown = trail.at(-1)?.run;
  const viewed = shown ? runWorkflow(shown, catalog) : workflow;
  const inputNode = standaloneNode || workflow;
  const values = inputValues(inputNode, standaloneNode ? standaloneInputs : runInputs);
  const runDefinition = useMemo(() => standaloneNode ? { steps: { run: { use: standaloneNode.name, in: values } } } : undefined, [standaloneNode, standaloneInputs]);
  const shownInputNames = partTarget ? upstreamInputs(workflow, partTarget, report) : Object.keys(inputNode.inputs || {});
  const inputCards = enterInputs && !standaloneNode ? boundaryCards(workflow, 'inputs')
    .map(card => ({ ...card, ports: card.ports.filter(name => shownInputNames.includes(name)) }))
    .filter(card => card.ports.length) : [];
  const grouped = inputCards.length > 1 || inputCards.some(card => card.title !== 'Inputs');
  const messages = runMessages(runError, shownInputNames);
  const runReason = checked.document !== content(workflow) || (checked.revision ?? '') !== revision ? '' : checked.error ? 'Fix the check error to run'
    : report.problems.length ? 'Fix problems to run' : '';
  const runDisabled = pending.includes('run') || pending.includes('inputs') || !!runReason;
  latest.current = {
    workflow, opened, report, checkedDocument: checked.document, checkedRevision: checked.revision ?? '',
    enterInputs, partTarget, standaloneNode, standaloneInputs, startingRun, editing: screen === 'Canvas' && !runId && !inspectedNode,
    runId, screen, naming,
    editsPast: edits.past.length, editsFuture: edits.future.length, diskChange, drafts, runInputs, runDisabled,
  };
  useEffect(() => {
    const previous = previousInputs.current;
    const inputs = workflow.inputs || {};
    if (previous.key !== opened.key) {
      previousInputs.current = { key: opened.key, inputs, removed: new Set() };
      return;
    }
    const removed = Object.keys(previous.inputs || {}).filter(name => !Object.hasOwn(inputs, name) || type(previous.inputs[name]) !== type(inputs[name]));
    previous.inputs = inputs;
    if (!removed.length) return;
    // A later history lookup must not restore a value under a reused name.
    for (const name of removed) previous.removed.add(name);
    setRunInputs(current => Object.fromEntries(Object.entries(current).filter(([name]) => !removed.includes(name))));
  }, [opened.key, workflow.inputs]);
  const historyInputs = previous => {
    const inputs = inputValues(latest.current.workflow, previous?.inputs || {});
    for (const name of previousInputs.current.removed) delete inputs[name];
    return inputs;
  };
  const perform = async (action, name) => {
    setPending(previous => [...previous, name]); setError('');
    try { await action(); } catch (error) { setError(error.message); }
    finally { setPending(previous => previous.filter(item => item !== name)); }
  };
  const updateDraft = useCallback((id, entry) => {
    setDrafts(prev => {
      const value = typeof entry === 'function' ? entry(prev[id]) : entry;
      if (!value) {
        if (!Object.hasOwn(prev, id)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: value };
    });
  }, []);
  const draftBlocks = (entry, stepName) => {
    if (!entry.detached && !entry.error) return false;
    if (!stepName) return true;
    if (entry.rootOutput) return false;
    if (!entry.rootStep && !entry.rootInput) return true;
    const { workflow, report } = latest.current;
    if (entry.rootStep) return upstreamSteps(workflow, stepName, report).has(entry.rootStep);
    return upstreamInputs(workflow, stepName, report).includes(entry.rootInput);
  };
  const hasBlockingDraft = stepName => Object.values(latest.current.drafts).some(entry => draftBlocks(entry, stepName));
  const blurEditor = () => {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active?.closest?.(`${editor}, #run-inputs`)) flushSync(() => active.blur());
  };
  const dirty = () => {
    const { workflow, opened, editing, drafts } = latest.current;
    return JSON.stringify(workflow) !== JSON.stringify(opened.workflow)
      || Object.keys(drafts).length > 0
      || editing && !!document.querySelector(editor + ' :is([data-draft="true"], :invalid)');
  };
  const canConfirm = () => !confirmationRef.current;
  const ask = (title, message, label, action, cancel = 'Cancel', onCancel = null) => {
    if (!canConfirm()) return;
    invalidatePluginInspection();
    confirmationRef.current = { title, message, label, action, cancel, onCancel };
    setConfirmation(confirmationRef.current);
  };
  const closeConfirmation = action => {
    confirmationRef.current = null;
    setConfirmation(null);
    action?.();
  };
  const leave = (action, onCancel = null) => {
    if (dirty()) ask('Unsaved changes', 'This workflow has changes that have not been saved. Discard them to continue?', 'Discard changes', action, 'Keep editing', onCancel);
    else action();
  };
  const valid = (includeForm = false) => {
    blurEditor();
    if (hasBlockingDraft()) { setError('Resolve or discard uncommitted drafts before continuing.'); return false; }
    const input = document.querySelector(editor + ' :invalid') || (includeForm && document.querySelector('#run-inputs :invalid'));
    if (input && !input.reportValidity()) return false;
    if (hasUnwiredOutputs?.(latest.current.workflow)) {
      setError('Connect each unwired output or choose Write value before continuing.');
      return false;
    }
    return true;
  };
  const validPart = (stepName, includeForm = false) => {
    blurEditor();
    if (hasBlockingDraft(stepName)) { setError('Resolve or discard uncommitted drafts before continuing.'); return false; }
    const boxInvalid = document.querySelector('.box-editor :invalid');
    if (boxInvalid) { boxInvalid.reportValidity(); return false; }
    if (includeForm) {
      const formInvalid = document.querySelector('#run-inputs :invalid');
      if (formInvalid) { formInvalid.reportValidity(); return false; }
    } else if (!latest.current.standaloneNode) {
      const needed = new Set(upstreamInputs(latest.current.workflow, stepName, latest.current.report));
      for (const field of document.querySelectorAll('#run-inputs [data-input]')) {
        if (!needed.has(field.getAttribute('data-input'))) continue;
        const invalid = field.querySelector(':invalid');
        if (invalid) { invalid.reportValidity(); return false; }
      }
    }
    const allowed = new Set([...upstreamSteps(latest.current.workflow, stepName, latest.current.report)].map(id => handle(['steps', id])));
    for (const node of document.querySelectorAll('.canvas-layout[data-editable] :is(.react-flow__node, .editor-inspector)')) {
      const id = node.getAttribute('data-id');
      if (!allowed.has(id) && parseBoundaryCard(id)?.kind !== 'inputs') continue;
      const input = node.querySelector(':invalid');
      if (input) { input.reportValidity(); return false; }
    }
    return true;
  };
  const closeInputs = () => {
    setEnterInputs(false); setPartTarget(null); setStandaloneNode(null); setStandaloneInputs({});
  };
  const cancelInputs = () => {
    if (latest.current.startingRun) return;
    runSeq.current++;
    closeInputs();
  };
  const replace = (node, back = '') => {
    runSeq.current++;
    navSeq.current++;
    docId.current++;
    latest.current.drafts = {};
    setDrafts({});
    dispatch({ type: 'reset', value: node.workflow });
    setOpened(previous => ({ name: node.name, version: node.version, workflow: node.workflow, key: previous.key + 1 }));
    setDiskChange(null); setDismissedDiskVersion('');
    setRunId(''); setRecord(null); setStepRun(null); setInspectedNode(null); setReturnTo(null); closeInputs(); setRunRequest(null); setScreen('Canvas'); setRunInputs({}); setRunError(''); setPendingSource(null); setReturnRun(back);
  };
  const confirmReplace = (loaded, { back = '', startNav, startDoc, startCatalog, startKey = null, requireDiskChange = false }) => {
    leave(async () => {
      if (navSeq.current !== startNav || docId.current !== startDoc) return;
      if (startKey !== null && latest.current.opened.key !== startKey) return;
      const disk = latest.current.diskChange;
      let stale = false;
      if (requireDiskChange) {
        stale = !disk || disk.name !== loaded.name || disk.kind !== 'changed' || disk.version !== loaded.version;
      } else if (disk?.name === loaded.name && (disk.kind !== 'changed' || disk.version !== loaded.version)) {
        stale = true;
      }
      if (!stale && latestCatalog.current !== startCatalog) {
        const live = latestCatalog.current.find(item => item.name === loaded.name);
        if (!live || !live.workflow || !live.version || live.version !== loaded.version) stale = true;
      }
      if (stale) {
        await refreshCatalog(true);
        return;
      }
      replace(loaded, back);
    }, () => {
      if (docId.current === startDoc && latestCatalog.current !== startCatalog) reconcileOpen(latestCatalog.current);
    });
  };
  const validWorkflowNode = (node, name) => !!node && node.name === name && !!node.workflow && !!node.version;
  const open = async (name, back = '') => {
    const startNav = ++navSeq.current, startDoc = docId.current, startCatalog = latestCatalog.current;
    try {
      for await (const node of call(op.show, name)) {
        if (navSeq.current !== startNav || docId.current !== startDoc) return;
        if (validWorkflowNode(node, name)) {
          confirmReplace(node, { back, startNav, startDoc, startCatalog });
          return;
        }
        if (latest.current.opened.name === name && latest.current.opened.version) {
          setDiskChange({ name, version: '', kind: node ? 'broken' : 'deleted' });
          return;
        }
        throw new Error(`"${name}" is not an editable workflow.`);
      }
    } catch (showError) {
      if (navSeq.current !== startNav || docId.current !== startDoc) return;
      let fallback;
      for await (const nodes of call(op.nodes)) {
        if (navSeq.current !== startNav || docId.current !== startDoc) return;
        fallback = nodes.find(node => validWorkflowNode(node, name));
      }
      if (navSeq.current !== startNav || docId.current !== startDoc) return;
      if (fallback) { confirmReplace(fallback, { back, startNav, startDoc, startCatalog }); return; }
      if (latest.current.opened.name === name && latest.current.opened.version) {
        setDiskChange({ name, version: '', kind: 'broken' });
        return;
      }
      if (docId.current === startDoc && latestCatalog.current !== startCatalog) reconcileOpen(latestCatalog.current);
      throw showError;
    }
  };
  const inspectWorkflow = name => perform(async () => {
    if (startingRun) return;
    blurEditor();
    const seq = ++navSeq.current;
    try {
      for await (const node of call(op.show, name)) {
        if (seq !== navSeq.current) return;
        if (!node?.workflow) throw new Error('This node has no workflow to inspect.');
        runSeq.current++;
        closeInputs(); setRunRequest(null); setReturnTo(null);
        setInspectedNode({ name, workflow: node.workflow });
        setRunId(''); setRecord(null); setScreen('Canvas');
      }
    } catch (error) { if (seq === navSeq.current) throw error; }
  }, 'open');
  const closeInspection = () => {
    navSeq.current++;
    cancelInputs();
    setInspectedNode(null);
  };
  const reloadFromDisk = name => perform(async () => {
    const startKey = latest.current.opened.key;
    const startNav = ++navSeq.current, startDoc = docId.current, startCatalog = latestCatalog.current;
    let loaded, failKind;
    try {
      let node;
      for await (node of call(op.show, name)) {}
      if (latest.current.opened.key !== startKey || navSeq.current !== startNav || docId.current !== startDoc) return;
      if (validWorkflowNode(node, name)) loaded = node;
      else if (node && !node.workflow) failKind = 'broken';
    } catch {}
    if (latest.current.opened.key !== startKey || navSeq.current !== startNav || docId.current !== startDoc) return;
    if (!loaded && !failKind) {
      try {
        let nodes = [];
        for await (nodes of call(op.nodes)) {}
        if (latest.current.opened.key !== startKey || navSeq.current !== startNav || docId.current !== startDoc) return;
        const fallback = nodes.find(item => validWorkflowNode(item, name));
        if (fallback) loaded = fallback;
        else failKind = nodes.some(item => item.name === name) ? 'broken' : 'deleted';
      } catch {
        failKind = 'broken';
      }
    }
    if (latest.current.opened.key !== startKey || navSeq.current !== startNav || docId.current !== startDoc) return;
    if (!loaded) {
      if (latest.current.opened.name === name) setDiskChange({ name, version: '', kind: failKind || 'deleted' });
      return;
    }
    confirmReplace(loaded, { startNav, startDoc, startCatalog, startKey, requireDiskChange: true });
  }, 'open');
  const reconcileOpen = nodes => {
    const cur = latest.current;
    if (saveInFlight.current || !cur.opened.name || !cur.opened.version) return;
    const diskNode = nodes.find(node => node.name === cur.opened.name);
    if (diskNode?.version === cur.opened.version) {
      setDiskChange(prev => prev?.name === cur.opened.name ? null : prev);
      return;
    }
    if (diskNode?.workflow && diskNode.version && JSON.stringify(diskNode.workflow) === JSON.stringify(cur.workflow)) {
      setOpened(prev => prev.key === cur.opened.key ? { ...prev, version: diskNode.version, workflow: diskNode.workflow } : prev);
      setDiskChange(prev => prev?.name === cur.opened.name ? null : prev);
      return;
    }
    if (diskNode?.workflow && diskNode.version) {
      const cleanIdle = !dirty() && cur.editsPast === 0 && cur.editsFuture === 0
        && !cur.runId && !cur.enterInputs && !cur.naming && !confirmationRef.current
        && cur.editing && !owner();
      if (cleanIdle) {
        docId.current++;
        navSeq.current++;
        dispatch({ type: 'reset', value: diskNode.workflow });
        setOpened(prev => prev.key === cur.opened.key ? { ...prev, version: diskNode.version, workflow: diskNode.workflow } : prev);
        setDiskChange(null);
        setDismissedDiskVersion('');
        return;
      }
      setDiskChange({ name: cur.opened.name, version: diskNode.version, kind: 'changed' });
      return;
    }
    setDiskChange({ name: cur.opened.name, version: '', kind: !diskNode ? 'deleted' : 'broken' });
  };
  const refreshCatalog = useCallback(async (reconcile = true) => {
    clearTimeout(catalogRetry.current);
    catalogRetry.current = null;
    const seq = ++catalogSeq.current;
    const startDoc = docId.current;
    try {
      for await (const nodes of call(op.nodes)) {
        if (seq !== catalogSeq.current) return;
        latestCatalog.current = nodes;
        setCatalog(nodes);
        if (reconcile && docId.current === startDoc) reconcileOpen(nodes);
      }
    } catch {
      if (mounted.current && seq === catalogSeq.current) {
        catalogRetry.current = setTimeout(() => { refreshCatalog(true); }, 1500);
      }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    perform(async () => {
      for await (const value of call(op.help)) setHelp(value);
      await refreshCatalog(true);
      for await (const rows of call(op.runs)) setGuide(previous => previous ?? rows.length === 0);
    }, 'open');
    return () => { mounted.current = false; clearTimeout(catalogRetry.current); catalogRetry.current = null; };
  }, [refreshCatalog]);
  useEffect(() => {
    if (!op.watch) return;
    let active = true, stream, timer, lastRev = null;
    const connect = async () => {
      stream = call(op.watch);
      try {
        for await (const event of stream) {
          if (!active) return;
          const nextRev = event?.revision || '';
          if (lastRev === null || nextRev !== lastRev) {
            lastRev = nextRev;
            setRevision(nextRev);
            refreshCatalog(true);
          }
        }
      } catch {}
      if (active) timer = setTimeout(connect, 1500);
    };
    connect();
    return () => { active = false; clearTimeout(timer); stream?.return(); };
  }, [refreshCatalog]);
  const receiveAvailable = useCallback(entries => setAvailablePlugins(entries || []), [revision, catalog]);
  const searchFailed = useCallback(message => { if (message) setError(message); }, []);
  useReply(op.search, [''], receiveAvailable, searchFailed);
  const installPlugin = pluginChangeHandler({ perform, setLog: setInstallLog, setChanged: setPluginChanges, onCatalogChanged: refreshCatalog });
  const addPluginFromCanvas = source => inspectSourceWith({
    source, perform, ask, canConfirm, setDraft: setPluginDraft, setSourceError: setError,
    install: (value, plugin) => installPlugin(op.add, value, plugin),
  });
  useReply(runId && screen === 'Canvas' && op['runs follow'], [runId], setRecord, setError);
  const receiveStepRun = useCallback(next => setStepRun(previous => previous && previous.id === next.id ? { ...previous, record: next, error: '' } : previous), []);
  const failStepRun = useCallback(message => { if (message) setStepRun(previous => previous ? { ...previous, error: message } : previous); }, []);
  useReply(stepRun?.id && !stepRun.record?.finished && screen === 'Canvas' && !runId ? op['runs follow'] : null, [stepRun?.id], receiveStepRun, failStepRun);
  const write = name => {
    const pendingNaming = latest.current.naming;
    const snapshot = pendingNaming?.workflow || latest.current.workflow, basedOn = latest.current.opened, isSaveAs = !!pendingNaming;
    saveInFlight.current = true;
    return perform(async () => {
      try {
        let saved;
        for await (const node of call(op.save, name, isSaveAs ? '' : basedOn.version, snapshot)) saved = node;
        if (pendingNaming?.replace) await pendingNaming.replace(saved.name);
        else if (latest.current.opened.key === basedOn.key) {
          latest.current.opened = { ...latest.current.opened, name: saved.name, version: saved.version, workflow: snapshot };
          setOpened(prev => prev.key === basedOn.key ? { ...prev, name: saved.name, version: saved.version, workflow: snapshot } : prev);
          setDiskChange(null);
          setDismissedDiskVersion('');
        }
        setNaming(null);
      } finally {
        saveInFlight.current = false;
        refreshCatalog(true);
      }
    }, 'save');
  };
  const saveAs = (getWorkflow = () => latest.current.workflow, replace) => {
    if (!(screen === 'Canvas' && inspectedNode) && !valid()) return;
    setName(''); setError(''); setNaming({ workflow: getWorkflow(), replace });
  };
  const save = () => {
    if (!latest.current.opened.name) return saveAs();
    if (valid()) write(latest.current.opened.name);
  };
  const run = seq => {
    const activeSeq = seq ?? ++runSeq.current;
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    const targetKey = curOpened.key;
    const isStale = () => latest.current.opened.key !== targetKey || runSeq.current !== activeSeq;
    const hasConflict = !!latest.current.diskChange && latest.current.diskChange.name === curOpened.name;
    const useSaved = !!curOpened.version && !hasConflict && content(curWorkflow) === content(curOpened.workflow);
    const target = useSaved ? curOpened.name : curWorkflow;
    const basedOn = useSaved ? curOpened.version : '';
    const curValues = inputValues(curWorkflow, latest.current.runInputs);
    return perform(async () => {
      if (isStale()) return;
      setRunError('');
      try {
        for await (const id of call(op.run, target, curValues, curOpened.name || 'Unsaved workflow', basedOn)) {
          if (isStale()) return;
          showRun(id, targetKey);
        }
      } catch (error) {
        if (isStale()) return;
        if (/changed on disk/i.test(error.message)) refreshCatalog(true);
        setPartTarget(null); setRunError(error.message); setEnterInputs(true);
      }
    }, 'run');
  };
  const startStandalone = (node, inputs, seq) => perform(async () => {
    setRunError('');
    try {
      const origin = inspectedNode ? { kind: 'inspect', node: inspectedNode } : { kind: 'editor' };
      for await (const id of call(op.run, node.name, inputs, node.name, node.version || '')) {
        if (seq === runSeq.current) showRun(id, null, origin);
      }
    } catch (error) {
      if (seq !== runSeq.current) return;
      if (/changed on disk/i.test(error.message)) {
        refreshCatalog(true);
        closeInputs();
        setError(error.message + ' Review the updated workflow before running it again.');
        return;
      }
      if (!Object.keys(node.inputs || {}).length) throw error;
      setRunError(error.message);
    }
  }, 'run');
  const runStandaloneNode = name => {
    if (startingRun) return;
    blurEditor();
    const seq = ++runSeq.current, nav = ++navSeq.current;
    const stale = () => seq !== runSeq.current || nav !== navSeq.current;
    closeInputs(); setRunRequest(null);
    return perform(async () => {
      try {
        for await (const node of call(op.show, name)) {
          if (stale()) return;
          if (!Object.keys(node.inputs || {}).length) return startStandalone(node, {}, seq);
          let previous;
          for await (const rows of call(op.runs)) previous = rows.find(row => row.node === name);
          if (stale()) return;
          setRunId(''); setRecord(null);
          setStandaloneInputs(inputValues(node, previous?.inputs));
          setStandaloneNode(node); setRunError(''); setEnterInputs(true);
        }
      } catch (error) { if (!stale()) throw error; }
    }, 'inputs');
  };
  const dismissStepRun = () => setStepRun(null);
  const startPart = (stepName, partValues, seq) => {
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    const curReport = latest.current.report;
    const curEditing = latest.current.editing;
    const targetKey = curOpened.key;
    const activeSeq = seq ?? ++runSeq.current;
    const isStale = () => latest.current.opened.key !== targetKey || runSeq.current !== activeSeq;
    const hasConflict = !!latest.current.diskChange && latest.current.diskChange.name === curOpened.name;
    const isSavedClean = !!curOpened.name && !!curOpened.version && !hasConflict && content(curWorkflow) === content(curOpened.workflow)
      && !(curEditing && document.querySelector(editor + ' :is([data-draft="true"], :invalid)'));
    const target = isSavedClean ? curOpened.name : curWorkflow;
    const basedOn = isSavedClean ? curOpened.version : '';
    return perform(async () => {
      if (isStale()) return;
      setRunError('');
      try {
        for await (const id of call(op['run part'], target, stepName, partValues, curOpened.name || 'Unsaved workflow', basedOn)) {
          if (isStale()) return;
          setEnterInputs(false); setPartTarget(null);
          setStepRun({ id, step: stepName, snapshot: content(curWorkflow), record: null, error: '' });
        }
      } catch (error) {
        if (isStale()) return;
        const needed = upstreamInputs(curWorkflow, stepName, curReport);
        if (isPartInputError(error.message, needed)) { setRunError(error.message); setPartTarget(stepName); setEnterInputs(true); }
        else {
          setEnterInputs(false); setPartTarget(null); setRunError('');
          setStepRun({ id: '', step: stepName, snapshot: content(curWorkflow), record: null, error: formatPartError(error.message) });
        }
      }
    }, 'run part');
  };
  const runTo = stepName => {
    blurEditor();
    const doc = content(latest.current.workflow);
    if (latest.current.checkedDocument === doc && latest.current.checkedRevision === revision && !validPart(stepName, false)) return;
    navSeq.current++;
    setRunRequest({ choice: 'part', step: stepName, seq: ++runSeq.current, document: doc });
  };
  const executePartRequest = (stepName, skipPrompt, seq) => {
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    const curReport = latest.current.report;
    const targetKey = curOpened.key;
    const isStale = () => latest.current.opened.key !== targetKey || runSeq.current !== seq;
    if (isStale()) return;
    if (!validPart(stepName, skipPrompt)) return;
    if (!skipPrompt && latest.current.enterInputs && latest.current.partTarget !== stepName) closeInputs();
    const curValues = inputValues(curWorkflow, latest.current.runInputs);
    const needed = upstreamInputs(curWorkflow, stepName, curReport);
    const hasMissing = !skipPrompt && needed.some(inputName => {
      const declaration = curWorkflow.inputs?.[inputName];
      const fallback = typeof declaration === 'object' ? declaration.default : undefined;
      return curValues[inputName] === undefined && fallback === undefined;
    });
    if (hasMissing) {
      perform(async () => {
        if (isStale()) return;
        let previous;
        if (curOpened.version) {
          try { for await (const rows of call(op.runs)) previous = rows.find(row => row.node === curOpened.name); }
          catch (err) { if (isStale()) return; throw err; }
        }
        if (isStale()) return;
        setRunInputs(current => ({ ...historyInputs(previous), ...inputValues(latest.current.workflow, current) }));
        setRunError(''); setPartTarget(stepName); setEnterInputs(true);
      }, 'inputs');
      return;
    }
    const partValues = Object.fromEntries(needed.filter(inputName => Object.hasOwn(curValues, inputName)).map(inputName => [inputName, curValues[inputName]]));
    startPart(stepName, partValues, seq);
  };
  const requestInputs = seq => {
    const activeSeq = seq ?? ++runSeq.current;
    if (runSeq.current !== activeSeq) return;
    const targetKey = latest.current.opened.key;
    const isStale = () => latest.current.opened.key !== targetKey || runSeq.current !== activeSeq;
    if (standaloneNode) closeInputs();
    else setPartTarget(null);
    if (!Object.keys(latest.current.workflow.inputs || {}).length) { run(activeSeq); return; }
    if (enterInputs && !partTarget && !standaloneNode) { runButton.current?.focus(); return; }
    perform(async () => {
      if (isStale()) return;
      const curOpened = latest.current.opened;
      let previous;
      if (curOpened.version) {
        try { for await (const rows of call(op.runs)) previous = rows.find(row => row.node === curOpened.name); }
        catch (err) { if (isStale()) return; throw err; }
      }
      if (isStale()) return;
      setRunInputs(historyInputs(previous)); setRunError(''); setEnterInputs(true);
    }, 'inputs');
  };
  const requestRun = (choice = 'inputs') => {
    if (!valid(choice === 'start') || latest.current.runDisabled) return;
    navSeq.current++;
    setRunRequest({ choice, seq: ++runSeq.current, document: content(latest.current.workflow) });
  };
  useEffect(() => {
    if (!runRequest) return;
    if (screen !== 'Canvas' || runRequest.document !== content(workflow)) { setRunRequest(null); return; }
    if (checked.document !== runRequest.document || (checked.revision ?? '') !== revision) return;
    setRunRequest(null);
    const isPart = runRequest.choice === 'part' || runRequest.choice === 'part-start';
    if (isPart) {
      if (!checked.error) executePartRequest(runRequest.step, runRequest.choice === 'part-start', runRequest.seq);
    } else if (!checked.error && !report.problems.length) {
      if (runRequest.choice === 'start') run(runRequest.seq); else requestInputs(runRequest.seq);
    }
  }, [runRequest, checked, revision, workflow, screen]);
  const showRun = (id, editor = null, origin = null) => {
    navSeq.current++; runSeq.current++;
    setPreview(null); setReturnRun(''); setPendingSource(null); setRunPath([]);
    setFromEditor(editor === latest.current.opened.key); setReturnTo(origin);
    closeInputs(); setInspectedNode(null);
    setRecord(previous => previous?.id === id ? previous : null); setRunId(id); setScreen('Canvas');
  };
  const backToEditing = () => {
    if (returnTo) {
      if (returnTo.kind === 'inspect') setInspectedNode(returnTo.node);
      setRunId(''); setRecord(null); setReturnTo(null);
      return;
    }
    if (pending.includes('open')) return;
    if (fromEditor || !record?.workflow) {
      if (fromEditor && record?.workflow && record.finished) {
        setStepRun({ id: record.id, step: '', snapshot: content(record.workflow), record, error: '' });
      }
      setRunId(''); setRecord(null);
    }
    else if (!record.unsaved && catalog.some(node => node.name === record.node && node.version)) perform(() => open(record.node, record.id), 'open');
    else leave(() => replace({ name: '', version: '', workflow: record.workflow }, record.id));
  };
  const useValue = path => {
    if (fromEditor && record?.workflow && record.finished) {
      setStepRun({ id: record.id, step: '', snapshot: content(record.workflow), record, error: '' });
    }
    setPendingSource(path); setRunId(''); setRecord(null);
  };
  const from = (step, start = false) => perform(async () => {
    for await (const value of call(op['runs from'], record.id, step, start)) {
      if (start) showRun(value, null, returnTo); else setPreview(value);
    }
  }, 'from');
  useEffect(() => {
    const warn = event => { if (dirty()) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const idle = () => screen === 'Canvas' && !runId && !inspectedNode && ownsPage();
  const navigate = name => { if (valid()) { navSeq.current++; setScreen(name); } };
  useShortcuts({
    close: (event, typed) => {
      if (owner()) return false;
      if (typed) event.target.blur();
      else if (error) setError('');
      else if (guide) setGuide(false);
      else if (screen === 'Canvas' && enterInputs) cancelInputs();
      else if (screen === 'Canvas' && inspectedNode) closeInspection();
      else if (screen === 'Canvas' && runId) { if (runPath.length) setRunPath(runPath.slice(0, -1)); else backToEditing(); }
      else return false;
    },
    screen: event => { if (owner()) return false; navigate(screens[Number(event.code.slice(-1)) - 1]); },
    save: () => { if (idle()) press(() => saveButton.current?.click()); },
    run: () => { if (idle() || screen === 'Canvas' && standaloneNode && ownsPage()) press(() => runButton.current?.form ? runButton.current.form.requestSubmit() : runButton.current?.click()); },
    undo: () => { if (idle() && !enterInputs) press(() => dispatch({ type: 'undo' })); else return false; },
    redo: () => { if (idle() && !enterInputs) press(() => dispatch({ type: 'redo' })); else return false; },
    help: () => { if (!ownsPage()) return false; setKeys(true); },
  });
  const catalogActions = {
    availablePlugins, onAddPlugin: addPluginFromCanvas, onInspect: inspectWorkflow, onRunNode: runStandaloneNode,
    onOpen: name => perform(() => open(name), 'open'), opening: pending.includes('open'),
  };
  const changeInputs = standaloneNode ? setStandaloneInputs : setRunInputs;
  const runFields = names => <div className="run-fields">{names.map(inputName => {
    const declaration = inputNode.inputs?.[inputName];
    const port = standaloneNode ? declaration : workflowDescription(report)?.inputs?.[inputName] || declaration;
    const fallback = declaration?.default;
    const required = fallback === undefined && !declaration?.optional;
    return <div className="port" key={inputName} data-input={inputName}>
      {required && <small>Required</small>}
      <Field label={inputName} availablePlugins={availablePlugins} onAddPlugin={addPluginFromCanvas} ownerName={standaloneNode?.name || ''}
        workflowDefinition={runDefinition} path={standaloneNode ? ['steps', 'run', 'in', inputName] : []}
        port={port} value={values[inputName]} required={required && values[inputName] === undefined} onChange={next => { changeInputs(current => set(current, [inputName], next)); setRunError(''); }} catalog={catalog} revision={revision} onManageSecrets={() => navigate('Secrets')} onOpenPlugins={() => navigate('Plugins')} references={false} />
      {fallback !== undefined && <div className="input-default"><small>Default</small><Value value={fallback} port={port} /></div>}
      {messages.filter(message => message.input === inputName).map((message, i) => <p className="problem" key={i}>{message.message}<DiagnosticAction message={message.message} onSecrets={() => navigate('Secrets')} onPlugins={() => navigate('Plugins')} /></p>)}
    </div>;
  })}</div>;
  return <main>
    <header className="app-header"><a className="brand" href="#" onClick={event => event.preventDefault()}>iNode<span>Local workflows</span></a>
      <nav>{screens.map((name, index) => <button key={name} title={tip('screen', name, undefined, index)} className={screen === name ? 'active' : 'quiet'} onClick={() => navigate(name)}>{name}</button>)}</nav>
      <div className="row"><button className="help-toggle quiet" title={tip('help')} onClick={() => setKeys(true)}>Shortcuts</button>
        <button className={guide ? 'active' : 'quiet'} aria-expanded={!!guide} onClick={() => setGuide(!guide)}>Guide</button></div>
    </header>
    {error && !naming && <div className="notice problem" role="alert"><span>{error}<DiagnosticAction message={error} onSecrets={() => navigate('Secrets')} onPlugins={() => navigate('Plugins')} /></span><button className="quiet" onClick={() => setError('')} title={tip('close', 'Close')}><Icon name="close" />Close</button></div>}
    <div className="page-content">{screen === 'Canvas' ? <div className="workspace">
      <section className="work"><div className={'toolbar ' + (runId ? 'run-bar' : inspectedNode ? 'read-only-bar' : '')}>
        {runId ? <>
          <div><small>Recorded run · Read-only</small>
            {trail.length ? <nav className="run-trail" aria-label="Run path">{trail.map((entry, i) => {
              const label = i === 0 && record?.step ? record.node + ' · ' + record.step : entry.label;
              return <span key={i}>
                {i > 0 && <span aria-hidden="true">›</span>}{i === trail.length - 1 ? <strong aria-current="page">{label}</strong>
                  : <button className="quiet" onClick={() => setRunPath(entry.path)}>{label}</button>}
              </span>;
            })}</nav> : <strong>Opening run…</strong>}
            {runPath.length > 0 && <strong>{shown.step ? shown.node + ' · ' + shown.step : shown.node}</strong>}
            {shown && <small>{shown.started ? 'Started ' + new Date(shown.started).toLocaleString() : 'Not started'}</small>}</div>
          <span className={'state ' + shown?.state}>{shown?.state}</span>
          {shown && <Duration record={shown} />}
          <button className="primary" title={tip('close', 'Back to editing')} disabled={pending.includes('open')} onClick={backToEditing}>Back to editing</button>
          {!runPath.length && <>
          {record && record.state !== 'running' && record.state !== 'waiting' && <button disabled={pending.includes('again')} onClick={() => perform(async () => {
            for await (const id of call(op['runs again'], record.id)) showRun(id, fromEditor ? opened.key : null, returnTo);
          }, 'again')}>{pending.includes('again') ? 'Starting…' : 'Run again'}</button>}
          {(record?.state === 'running' || record?.state === 'waiting') && <button disabled={pending.includes('stop')} onClick={() => perform(async () => {
            for await (const _ of call(op['runs stop'], record.id)) {}
          }, 'stop')}>{pending.includes('stop') ? 'Stopping…' : 'Stop run'}</button>}
          {record?.workflow && record.finished && <small>Select a step to inspect it or Run from here.</small>}
          </>}
        </> : inspectedNode ? <>
          <div><small>Plugin workflow · Read-only</small><strong>{inspectedNode.name}</strong></div>
          <button className="primary" disabled={pending.includes('save')} onClick={() => saveAs(() => inspectedNode.workflow, async savedName => {
            await open(savedName);
            return true;
          })}>Save a copy</button>
          <button title={tip('close', 'Back to editing')} onClick={closeInspection}>Back to editing</button>
        </> : <>
          <button className="quiet" onClick={() => leave(() => replace({ name: '', version: '', workflow: empty }))}>New</button>
          <button aria-label="Undo" title={tip('undo')} disabled={!edits.past.length} onClick={() => dispatch({ type: 'undo' })}><Icon name="undo" /></button>
          <button aria-label="Redo" title={tip('redo')} disabled={!edits.future.length} onClick={() => dispatch({ type: 'redo' })}><Icon name="redo" /></button>
          {returnRun && <button disabled={unsaved} title={unsaved ? 'Save changes first' : undefined} onClick={() => showRun(returnRun, opened.key)}>Back to run</button>}
          <strong>{opened.name || 'New workflow'}</strong>
          <input className="toolbar-description" aria-label="Workflow description" placeholder="Add a description…" value={workflow.doc || ''} onFocus={() => { descriptionVisit.current = {}; }}
            onChange={event => { const value = event.target.value; setWorkflow(current => set(current, ['doc'], value), descriptionVisit.current); }} />
          <span className="save-state">{unsaved ? 'Unsaved' : opened.version ? 'Saved' : 'Not saved'}</span>
          <button ref={saveButton} title={tip('save')} disabled={pending.includes('save')} onClick={save}>{pending.includes('save') ? 'Saving…' : 'Save'}</button>
          <button ref={enterInputs ? undefined : runButton} type="button" title={tip('run', checked.error || runReason || 'Run')} className="primary"
            disabled={runDisabled} onClick={() => requestRun()}>
            <Icon name="run" />{pending.includes('run') ? 'Starting…' : pending.includes('inputs') ? 'Loading inputs…' : 'Run'}
          </button>
        </>}
      </div>
        {!runId && enterInputs && <form id="run-inputs" className="run-panel" onSubmit={event => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (standaloneNode) {
            blurEditor();
            const invalid = document.querySelector('#run-inputs :invalid');
            if (invalid) { invalid.reportValidity(); return; }
            if (!startingRun) startStandalone(standaloneNode, inputValues(standaloneNode, latest.current.standaloneInputs), ++runSeq.current);
          } else if (partTarget) {
            if (validPart(partTarget, true)) {
              navSeq.current++;
              setRunRequest({ choice: 'part-start', step: partTarget, seq: ++runSeq.current, document: content(latest.current.workflow) });
            }
          } else requestRun('start');
        }}>
          <h2>{standaloneNode ? 'Run ' + standaloneNode.name : partTarget ? 'Run to ' + partTarget : 'Run inputs'}</h2>
          {messages.filter(message => !message.input).map((message, i) => <p className="problem" key={i}>{message.message}<DiagnosticAction message={message.message} onSecrets={() => navigate('Secrets')} onPlugins={() => navigate('Plugins')} /></p>)}
          {grouped ? inputCards.map(card => <section className="run-group" key={card.nodeId}>
            <h3 className="run-group-title">{card.title}</h3>{runFields(card.ports)}
          </section>) : runFields(inputCards[0]?.ports || shownInputNames)}
          <div className="row"><button ref={runButton} type="submit" className="primary" disabled={standaloneNode || partTarget ? startingRun : runDisabled} title={tip('run', (partTarget || standaloneNode ? '' : runReason) || (partTarget ? 'Run to ' + partTarget : 'Start run'))}><Icon name="run" />{pending.includes('run') || pending.includes('run part') ? 'Starting…' : partTarget ? 'Run to ' + partTarget : 'Start run'}</button>
            <button type="button" disabled={startingRun} title={tip('close', 'Cancel')} onClick={cancelInputs}>Cancel</button></div>
        </form>}
        {!runId && !inspectedNode && blockingDrafts.map(([id, entry]) => <div className="notice draft-warning" role="status" key={id}>
          <span>Preserved draft for {entry.path.join('.')}: <code>{entry.text}</code>{entry.error ? ' · ' + entry.error : ''}</span>
          <button type="button" onClick={() => updateDraft(id, null)}>Discard draft</button>
        </div>)}
        {!runId && !inspectedNode && diskBanner && <div className="notice disk-change" role="status">
          <span>{diskBanner.kind === 'changed' ? `${diskBanner.name} changed on disk.`
            : diskBanner.kind === 'deleted' ? `${diskBanner.name} was removed on disk.`
            : `${diskBanner.name} on disk has errors and could not be loaded.`}</span>
          <div className="row">
            {diskBanner.kind === 'changed' ? <button type="button" onClick={() => reloadFromDisk(diskBanner.name)}>Reload from disk</button>
              : <button type="button" onClick={() => saveAs()}>Save as</button>}
            <button type="button" className="quiet" onClick={() => setDismissedDiskVersion(diskKey(diskBanner))}>Dismiss</button>
          </div>
        </div>}
        {shown?.error && <div className="notice problem"><span>{shown.error}<DiagnosticAction message={shown.error} onSecrets={() => navigate('Secrets')} onPlugins={() => navigate('Plugins')} /></span></div>}
        <Source source={shown?.source} showRun={showRun} fail={setError} />
        {runId && !record && !fromEditor ? <p className="loading">Opening run…</p> :
          inspectedNode && !runId ? <Canvas key={'inspect:' + inspectedNode.name} workflow={inspectedNode.workflow} workflowName={inspectedNode.name} catalog={catalog} readOnlyMode="plugin" revision={revision} {...catalogActions} /> :
          <Canvas key={runId && (!fromEditor || runPath.length) ? runId + JSON.stringify(runPath) : opened.key} workflowName={runId ? '' : opened.name || ''} workflow={fromEditor && !runPath.length && !record?.step ? { ...viewed, view: workflow.view } : viewed} catalog={catalog}
            onEdit={runId ? undefined : setWorkflow} record={shown} stepRun={runId ? undefined : stepRun} onDismissStepRun={dismissStepRun} onOpenRun={id => showRun(id, opened.key)}
            onRunPart={runId ? undefined : runTo} runningPart={pending.includes('run part')} revision={revision} drafts={runId ? undefined : drafts} onDraftChange={runId ? undefined : updateDraft} onManageSecrets={() => navigate('Secrets')} onOpenPlugins={() => navigate('Plugins')} onCatalogChanged={refreshCatalog}
            trail={[opened.name || 'New workflow']} onFrom={!runPath.length && record?.workflow && record.finished && !pending.includes('from') ? from : undefined}
            onCall={record && (path => setRunPath([...runPath, ...path]))}
            onUse={!runId ? path => setPendingSource(path) : !runPath.length && fromEditor && record?.finished ? useValue : undefined} pendingSource={!runId && pendingSource} onConnected={() => setPendingSource(null)}
            {...catalogActions} onSave={saveAs} onCheck={setChecked} />}
        {shown && <details className="report run-outputs" open><summary>Run outputs</summary>
          {shown.state === 'done' && shown.workflow && !Object.keys(shown.workflow.outputs || {}).length && !Object.keys(shown.outputs || {}).length
            ? <p className="empty-outputs">No workflow outputs declared. Showing the last finished step above — use Give this back while editing to return outputs from this workflow.</p>
            : <Value value={shown.outputs ?? undefined} port={{ fields: workflowDescription(report)?.outputs }} />}
        </details>}
      </section>
    </div> : screen === 'Runs' ? <Runs showRun={showRun} fail={setError} trigger={runFilter} /> : screen === 'When' ?
      <When catalog={catalog} showSecrets={() => navigate('Secrets')} onSave={saveAs} perform={perform} pending={pending} ask={ask} fail={setError} showRun={showRun} showRuns={name => { setRunFilter(name); setScreen('Runs'); }} revision={revision} /> : screen === 'Secrets' ?
      <Secrets perform={perform} pending={pending} ask={ask} fail={setError} revision={revision} /> :
      <Plugins sources={help.sources} catalog={catalog} onCatalogChanged={refreshCatalog} revision={revision} perform={perform} pending={pending} ask={ask} canConfirm={canConfirm} fail={setError} log={installLog} setLog={setInstallLog} changed={pluginChanges} setChanged={setPluginChanges} draft={pluginDraft} setDraft={setPluginDraft} showSecrets={() => navigate('Secrets')} />}
    {guide && <Guide text={help.tutorial} onClose={() => setGuide(false)} />}</div>
    {pluginDraft && screen !== 'Plugins' && screen !== 'Secrets' && <PluginInspection draft={pluginDraft} setDraft={setPluginDraft} change={installPlugin} pending={pending} showSecrets={() => navigate('Secrets')} revision={revision} />}
    {preview && <Dialog className="box-editor" label="Run from here preview" onClose={() => setPreview(null)}>
        <div className="toolbar"><strong>Run from here</strong><button disabled={pending.includes('from')} onClick={() => from(preview.source.step, true)}>Start run</button><button title={tip('close', 'Back')} disabled={pending.includes('from')} onClick={() => setPreview(null)}>Back</button></div>
        <Source source={preview.source} showRun={showRun} fail={setError} />
        {error && <p className="notice problem">{error}</p>}
        <Canvas workflow={preview.workflow} catalog={catalog} record={preview} />
    </Dialog>}
    {keys && <Dialog className="run-inputs shortcuts" label="Shortcuts" closedby="any" onClose={() => setKeys(false)}>
      <Shortcuts />
    </Dialog>}
    {naming && <Dialog className="run-inputs" label="Save workflow" onClose={() => { if (!pending.includes('save')) setNaming(null); }}><form onSubmit={event => { event.preventDefault(); write(name); }}>
      <h2>Save workflow</h2><label>Name<input aria-label="Workflow name" autoFocus required disabled={pending.includes('save')} value={name} onChange={event => setName(event.target.value)} /></label>
      {error && <p className="problem" role="alert">{error}</p>}
      <div className="row"><button type="button" title={tip('close', 'Cancel')} disabled={pending.includes('save')} onClick={() => setNaming(null)}>Cancel</button><button className="primary" type="submit" disabled={pending.includes('save')}>{pending.includes('save') ? 'Saving…' : 'Save'}</button></div>
    </form></Dialog>}
    {confirmation && <Dialog className="run-inputs" label={confirmation.title} onClose={() => closeConfirmation(confirmation.onCancel)}>
      <h2>{confirmation.title}</h2><div>{confirmation.message}</div>
      <div className="row"><button autoFocus title={tip('close', confirmation.cancel)} onClick={() => closeConfirmation(confirmation.onCancel)}>{confirmation.cancel}</button><button className="primary" onClick={() => closeConfirmation(confirmation.action)}>{confirmation.label}</button></div>
    </Dialog>}
  </main>;
}

function Shortcuts() {
  const [query, setQuery] = useState(''), rows = findShortcuts(query);
  return <>
    <h2>Shortcuts</h2><input aria-label="Filter shortcuts" placeholder="Filter shortcuts" autoFocus value={query} onChange={event => setQuery(event.target.value)} />
    {[...new Set(rows.map(row => row.group))].map(group => <section key={group}><h3>{group}</h3>
      {rows.filter(row => row.group === group).map(row => <p key={row.id}><kbd>{keysText(row)}</kbd>{row.label}</p>)}</section>)}
    {!rows.length && <p>No shortcut matches</p>}
  </>;
}
