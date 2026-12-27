import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Canvas, Field, hasUnwiredOutputs } from './Canvas';
import { DiagnosticAction, Dialog, invalidateSecrets, owner, ownsPage, press, useErrorMessage, useReply, useShortcuts } from './ui';
import { call, op } from './client';
import { boundaryCards, parseBoundaryCard, content, draftTarget, emptyReport, firstMissingRequiredInput, formatPartError, handle, history, inputValues, isCorruptRun, isPartInputError, findShortcuts, keysText, problemTarget, runMessages, runTrail, runWorkflow, set, shortcut, tip, type, upstreamInputs, upstreamSteps, workflowDescription } from './model';
import { hasTriggerDraft, triggerDraft, useTriggerMutations, When } from './When';
import { Secrets } from './Secrets';
import { Runs } from './Runs';
import { Duration, Value } from './Value';
import { Guide } from './Guide';
import { PluginInspection, Plugins, inspectSourceWith, invalidatePluginInspection, pluginChangeHandler } from './Plugins';
import { Icon } from './Icon';

function Source({ source, showRun, fail, disabled, onMissing, removed }) {
  const [record, setRecord] = useState(null);
  const [failure, setFailure] = useState(null);
  const failed = useCallback((message, error) => {
    if (source && (error?.kind === 'not_found' || error?.kind === 'corrupt')) {
      setFailure({ id: source.run, kind: error.kind, message });
      if (error.kind === 'not_found') onMissing?.(source.run);
    } else { setFailure(null); fail(message); }
  }, [source?.run, fail, onMissing]);
  useReply(source && op['runs show'], [source?.run], setRecord, failed);
  const unavailable = failure?.id === source?.run ? failure : null;
  return source && <div className="toolbar">Source run {removed || unavailable
    ? <span className="removed-tag" title={unavailable?.message}>{source.run} ({unavailable?.kind === 'corrupt' ? 'corrupt' : 'removed'})</span>
    : <button className="quiet" disabled={disabled} onClick={() => showRun(source.run)}>{source.run}</button>}
    <span>Step {source.step}{!removed && !unavailable && record?.id === source.run && <> · finished {new Date(record.finished).toLocaleString()} ({Math.floor((Date.now() - new Date(record.finished)) / 1000)} seconds ago)</>}</span>
  </div>;
}

const empty = { inputs: {}, steps: {}, outputs: {} };
const editor = ':is(.canvas-layout[data-editable], .box-editor)';
const screens = ['Canvas', 'Runs', 'When', 'Plugins', 'Secrets'];
const savedManualRun = (rows, name) => rows.find(row => !isCorruptRun(row) && row.node === name && !row.step && !row.trigger && !row.unsaved);

async function loadPreviousInputs(name, stale) {
  let rows;
  try {
    for await (const result of call(op.runs)) rows = result;
  } catch (error) { if (stale()) return; throw error; }
  if (stale()) return;
  const match = savedManualRun(rows || [], name);
  if (!match) return {};
  try {
    let previous;
    for await (const run of call(op['runs show'], match.id)) previous = run.inputs;
    if (!stale()) return previous || {};
  } catch (error) {
    if (stale()) return;
    if (error?.kind === 'not_found') return {};
    throw error;
  }
}

function changeDraft(previous, id, entry) {
  const value = typeof entry === 'function' ? entry(previous[id]) : entry;
  if (value) return { ...previous, [id]: value };
  if (!Object.hasOwn(previous, id)) return previous;
  const next = { ...previous };
  delete next[id];
  return next;
}

function reportInvalid(el) {
  if (!el) return true;
  el.closest?.('#run-inputs')?.setAttribute?.('data-validated', 'true');
  if (el.matches?.('.sr-required')) {
    const trigger = el.closest?.('.box-picker')?.querySelector?.('.box-picker-trigger')
      || el.closest?.('.kv-editor')?.querySelector?.('.kv-add');
    if (trigger) {
      trigger.scrollIntoView?.({ block: 'nearest' });
      trigger.focus?.({ preventScroll: true });
      el.addEventListener?.('invalid', event => event.preventDefault(), { once: true });
    }
  } else el.scrollIntoView?.({ block: 'nearest' });
  el.reportValidity?.();
  return false;
}

export function App() {
  const [catalog, setCatalog] = useState([]);
  const [edits, dispatch] = useReducer(history, { present: empty, past: [], future: [] });
  const workflow = edits.present;
  const setWorkflow = (value, group) => dispatch({ type: 'edit', value, group });
  const [opened, setOpened] = useState({ name: '', version: '', workflow: empty, key: 0 });
  const [record, setRecord] = useState(null);
  const [runId, setRunId] = useState('');
  const [followFailure, setFollowFailure] = useState(null);
  const runFailure = !record && followFailure?.id === runId ? followFailure : null;
  const runMissing = runFailure?.kind === 'not_found';
  const [inspectedNode, setInspectedNode] = useState(null);
  const [standaloneNode, setStandaloneNode] = useState(null);
  const [standaloneInputs, setStandaloneInputs] = useState({});
  const [availablePlugins, setAvailablePlugins] = useState([]);
  const [runPath, setRunPath] = useState([]);
  const [screen, setScreen] = useState('Canvas');
  const [guide, setGuide] = useState(null);
  const [help, setHelp] = useState({ tutorial: '', sources: [] });
  const [runFilters, setRunFilters] = useState({ node: '', state: '', trigger: '' });
  const [installLog, setInstallLog] = useState('');
  const [pluginDraft, setPluginDraft] = useState(null);
  const [runInputs, setRunInputs] = useState({});
  const previousInputs = useRef({ key: opened.key, inputs: workflow.inputs });
  const [enterInputs, setEnterInputs] = useState(false);
  const [partTarget, setPartTarget] = useState(null);
  const [stepRun, setStepRun] = useState(null);
  const [checked, setChecked] = useState({ document: null, revision: '', report: emptyReport });
  const [projectRevision, setRevision] = useState('');
  const [runsRev, setRunsRev] = useState(0);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const revision = reconnectSeq ? projectRevision + ':' + reconnectSeq : projectRevision;
  const runsRevision = runsRev + ':' + reconnectSeq;
  const [diskChange, setDiskChange] = useState(null);
  const [dismissedDiskVersion, setDismissedDiskVersion] = useState('');
  const [runError, setRunError] = useState('');
  const [runRequest, setRunRequest] = useState(null);
  const [fromEditor, setFromEditor] = useState(false);
  const [returnTo, setReturnTo] = useState(null);
  const [pendingSource, setPendingSource] = useState(null);
  const [preview, setPreview] = useState(null);
  const [returnRun, setReturnRun] = useState(null);
  const [error, setError] = useErrorMessage();
  const [pending, setPending] = useState([]);
  const [confirmation, setConfirmation] = useState(null);
  const confirmationRef = useRef(null);
  const [naming, setNaming] = useState(null);
  const [keys, setKeys] = useState(false);
  const [name, setName] = useState('');
  const [drafts, setDrafts] = useState({});
  const [copiedDraft, setCopiedDraft] = useState(null);
  const [runFocus, setRunFocus] = useState(null);
  const [focusRequest, setFocusRequest] = useState(null);
  const toolbarRunRef = useRef(null), runInvokerRef = useRef(null);
  const backToEditingRef = useRef(null), focusBack = useRef(false);
  const narrowViewport = useMemo(() => window.matchMedia?.('(max-width: 700px)'), []);
  const [narrow, setNarrow] = useState(!!narrowViewport?.matches);
  const inputLookup = useRef(null);
  const prefilledKeyRef = useRef(-1), clearedInputsRef = useRef(new Set());
  const [whenPreset, setWhenPreset] = useState(null), [secretPreset, setSecretPreset] = useState(null);
  const [whenDraft, setWhenDraft] = useState(triggerDraft);
  const [whenFieldDrafts, setWhenFieldDrafts] = useState({});
  const [whenEditing, setWhenEditing] = useState(null);
  const triggerMutations = useTriggerMutations();
  const [whenComposerOpen, setWhenComposerOpen] = useState(null);
  const whenDraftRef = useRef(null);
  if (whenDraftRef.current?.draft !== whenDraft || whenDraftRef.current.fields !== whenFieldDrafts || whenDraftRef.current.open !== whenComposerOpen || whenDraftRef.current.editing !== whenEditing) {
    whenDraftRef.current = { draft: whenDraft, fields: whenFieldDrafts, open: whenComposerOpen, editing: whenEditing };
  }
  const presetSeq = useRef(0);
  const previewSeq = useRef(0);
  const livePickRef = useRef({ runId: '', picked: false, revealed: false });
  const editorSelectionRef = useRef([]);
  const [stepRunHidden, setStepRunHidden] = useState(false);
  const [followRetry, setFollowRetry] = useState(0);
  const focusSeq = useRef(0), lastHandledRunFocusRef = useRef(0), focusReqSeq = useRef(0);
  const latest = useRef({ workflow, opened, report: emptyReport, drafts: {}, runInputs: {}, runDisabled: false }), saveButton = useRef(null), runButton = useRef(null), descriptionVisit = useRef({}), flushCheck = useRef(null), runSeq = useRef(0), docId = useRef(0), navSeq = useRef(0), catalogSeq = useRef(0), latestCatalog = useRef([]), catalogRetry = useRef(null), saveInFlight = useRef(false), mounted = useRef(true);
  const report = checked.report;
  const diskKey = item => item ? item.name + ':' + item.kind + ':' + item.version : '';
  const hasDiskConflict = !!diskChange && diskChange.name === opened.name;
  const diskBanner = hasDiskConflict && dismissedDiskVersion !== diskKey(diskChange) ? diskChange : null;
  const blockingDrafts = Object.entries(drafts).filter(([, entry]) => entry.detached || !!entry.error);
  const startingRun = pending.includes('run') || pending.includes('run part');
  const liveActive = !!stepRun?.id && !stepRun.removed && (!stepRun.record || stepRun.record.state === 'running' || stepRun.record.state === 'waiting');
  const launchLocked = startingRun || liveActive;
  const previewToken = previewSeq.current;
  const previewPending = pending.includes('from:' + previewToken);
  const previewLocked = () => previewPending || previewToken !== previewSeq.current;
  const unsaved = JSON.stringify(workflow) !== JSON.stringify(opened.workflow) || Object.keys(drafts).length > 0;
  const previewUnsaved = !record?.unsaved && !!opened.name && record?.node === opened.name && unsaved;
  const inputCount = Object.keys(workflow.inputs || {}).length;
  const liveState = stepRun?.removed ? 'removed' : stepRun?.record?.state || (stepRun?.error ? 'failed' : 'running');
  const stoppingLiveRun = pending.includes('stop live');
  const againPending = pending.includes('again');
  const backDisabled = pending.includes('open') || againPending;
  const backLabel = runMissing || returnTo?.kind === 'runs' ? 'Back to Runs' : returnTo?.kind === 'when' ? 'Back to When' : 'Back to editing';
  const trail = record ? runTrail(record, runPath) : [];
  const shown = trail.at(-1)?.run;
  const innerEntry = trail.slice(1).findLast(({ run }) => run?.workflow && run.node && run.node !== '(inline)'
    && catalog.some(node => node.name === run.node && node.version && !node.problem));
  const innerTarget = innerEntry?.run;
  const enclosingStep = record?.finished && runPath.length && Object.hasOwn(record.workflow?.steps || {}, runPath[0]) ? runPath[0] : null;
  const emptyOutputs = shown?.state === 'done' && !!shown.workflow && !Object.keys(shown.workflow.outputs || {}).length && !Object.keys(shown.outputs || {}).length;
  const viewed = shown ? runWorkflow(shown, catalog) : workflow;
  const inputNode = standaloneNode || workflow;
  const values = inputValues(inputNode, standaloneNode ? standaloneInputs : runInputs);
  const runDefinition = useMemo(() => standaloneNode ? { steps: { run: { use: standaloneNode.name, in: values } } } : undefined, [standaloneNode, standaloneInputs]);
  const shownInputNames = partTarget ? upstreamInputs(workflow, partTarget, report) : Object.keys(inputNode.inputs || {});
  const inputCards = enterInputs && !standaloneNode ? boundaryCards(workflow, 'inputs')
    .map(card => ({ ...card, ports: card.ports.filter(name => shownInputNames.includes(name)) }))
    .filter(card => card.ports.length) : [];
  const grouped = inputCards.length > 1 || inputCards.some(card => card.title !== 'Inputs');
  const runPromptKey = standaloneNode ? 'node:' + standaloneNode.name : partTarget ? 'part:' + partTarget : 'workflow:' + opened.key;
  const messages = runMessages(runError, shownInputNames);
  const fresh = checked.document === content(workflow) && (checked.revision ?? '') === revision;
  const runReason = liveActive ? 'Stop the current run first' : !fresh ? '' : checked.error ? 'Fix the check error to run'
    : report.problems.length ? 'Fix problems to run' : '';
  const loadingInputs = pending.includes('inputs');
  const waitingLaunch = !enterInputs && (loadingInputs || !!runRequest);
  const runDisabled = launchLocked || loadingInputs || !!runReason;
  latest.current = {
    workflow, opened, report, revision, checkedDocument: checked.document, checkedRevision: checked.revision ?? '',
    enterInputs, partTarget, standaloneNode, standaloneInputs, startingRun, editing: screen === 'Canvas' && !runId && !inspectedNode,
    runId, record, screen, naming, loadingInputs, runRequest, preview, againPending, liveActive, stepRun,
    editsPast: edits.past.length, editsFuture: edits.future.length, diskChange, drafts, runInputs, runDisabled,
  };
  useEffect(() => {
    const resize = event => setNarrow(event.matches);
    narrowViewport?.addEventListener?.('change', resize);
    return () => narrowViewport?.removeEventListener?.('change', resize);
  }, [narrowViewport]);
  useEffect(() => {
    if (enterInputs) runButton.current?.form?.removeAttribute?.('data-validated');
  }, [enterInputs, runInputs, standaloneInputs, runPromptKey]);
  useEffect(() => {
    if (!runId || !focusBack.current) return;
    focusBack.current = false;
    backToEditingRef.current?.focus?.({ preventScroll: true });
  }, [runId]);
  useEffect(() => {
    if (!runFocus || lastHandledRunFocusRef.current === runFocus.id) return;
    lastHandledRunFocusRef.current = runFocus.id;
    if (!enterInputs || !runFocus.allowFocus || owner()) return;
    const form = runButton.current?.form || document.getElementById?.('run-inputs');
    if (!form) return;
    const fieldSlot = name => {
      if (name === undefined) return;
      const slot = Array.from(form.querySelectorAll?.('[data-input]') || []).find(el => el.getAttribute('data-input') === name);
      return slot?.querySelector('.box-picker-trigger, input:not(.sr-required):not([type="hidden"]), textarea, select') || slot?.querySelector('button:not(.clear)');
    };
    const order = grouped ? inputCards.flatMap(card => card.ports) : inputCards[0]?.ports || shownInputNames;
    const target = (runFocus.kind === 'error'
      ? fieldSlot(messages.find(message => message.input)?.input) || form.querySelector?.('.problem')
      : fieldSlot(firstMissingRequiredInput(inputNode.inputs, values, order))) || runButton.current;
    target?.focus?.({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [enterInputs, runFocus]);
  useEffect(() => {
    const previous = previousInputs.current;
    const inputs = workflow.inputs || {};
    if (previous.key !== opened.key) {
      previousInputs.current = { key: opened.key, inputs };
      clearedInputsRef.current.clear();
      return;
    }
    const removed = Object.keys(previous.inputs || {}).filter(name => !Object.hasOwn(inputs, name) || type(previous.inputs[name]) !== type(inputs[name]));
    previous.inputs = inputs;
    if (!removed.length) return;
    // A later history lookup must not restore a value under a reused name.
    for (const name of removed) clearedInputsRef.current.add(name);
    setRunInputs(current => Object.fromEntries(Object.entries(current).filter(([name]) => !removed.includes(name))));
  }, [opened.key, workflow.inputs]);
  const historyInputs = previous => {
    const inputs = inputValues(latest.current.workflow, previous);
    for (const name of clearedInputsRef.current) delete inputs[name];
    return inputs;
  };
  const clearInputsLookup = () => {
    if (!inputLookup.current) return;
    inputLookup.current = null;
    setPending(previous => previous.filter(item => item !== 'inputs'));
  };
  const perform = async (action, name, lookup) => {
    if (lookup) inputLookup.current = lookup;
    setPending(previous => [...previous, name]); setError('');
    try { return await action(); } catch (error) { setError(error.message); }
    finally {
      if (!lookup) setPending(previous => previous.filter(item => item !== name));
      else if (lookup === inputLookup.current) clearInputsLookup();
    }
  };
  const invalidateLaunch = () => {
    runSeq.current++;
    clearInputsLookup();
    setRunRequest(null);
  };
  const draftAffectsPending = (entry, stepName) => {
    if (!entry) return false;
    if (!stepName) return true;
    if (entry.rootOutput) return false;
    if (!entry.rootStep && !entry.rootInput) return true;
    const { workflow, report } = latest.current;
    if (entry.rootStep) return upstreamSteps(workflow, stepName, report).has(entry.rootStep);
    return upstreamInputs(workflow, stepName, report).includes(entry.rootInput);
  };
  const hasActiveDraft = stepName => Object.values(latest.current.drafts).some(entry => !entry.detached && draftAffectsPending(entry, stepName));
  const hasBlockingDraft = stepName => Object.values(latest.current.drafts).some(entry => (entry.detached || entry.error) && draftAffectsPending(entry, stepName));
  const updateDraft = useCallback((id, entry) => {
    const { runRequest, loadingInputs, standaloneNode, startingRun } = latest.current;
    // The check queue clears before the input history lookup finishes.
    const request = runRequest || (loadingInputs && inputLookup.current);
    if (!startingRun && request?.seq === runSeq.current && !standaloneNode && !request.standalone
      && entry && typeof entry === 'object' && !entry.detached && draftAffectsPending(entry, request.step)) invalidateLaunch();
    setDrafts(prev => changeDraft(prev, id, entry));
  }, []);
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
    if (!reportInvalid(input)) return false;
    if (hasUnwiredOutputs?.(latest.current.workflow)) {
      setError('Connect each unwired output or choose Write value before continuing.');
      return false;
    }
    return true;
  };
  const validPart = (stepName, includeForm = false) => {
    blurEditor();
    if (hasBlockingDraft(stepName)) { setError('Resolve or discard uncommitted drafts before continuing.'); return false; }
    if (!reportInvalid(document.querySelector('.box-editor :invalid'))) return false;
    if (includeForm) {
      if (!reportInvalid(document.querySelector('#run-inputs :invalid'))) return false;
    } else if (!latest.current.standaloneNode) {
      const needed = new Set(upstreamInputs(latest.current.workflow, stepName, latest.current.report));
      for (const field of document.querySelectorAll('#run-inputs [data-input]')) {
        if (!needed.has(field.getAttribute('data-input'))) continue;
        if (!reportInvalid(field.querySelector(':invalid'))) return false;
      }
    }
    const allowed = new Set([...upstreamSteps(latest.current.workflow, stepName, latest.current.report)].map(id => handle(['steps', id])));
    for (const node of document.querySelectorAll('.canvas-layout[data-editable] :is(.react-flow__node, .editor-inspector)')) {
      const id = node.getAttribute('data-id');
      if (!allowed.has(id) && parseBoundaryCard(id)?.kind !== 'inputs') continue;
      if (!reportInvalid(node.querySelector(':invalid'))) return false;
    }
    return true;
  };
  const ownsRunFocus = () => {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    return !active || active === document.body || active === runInvokerRef.current || !!active.closest?.('#run-inputs');
  };
  const showInputs = (error = '') => {
    // Mounting the drawer can blur the inspector as it becomes inert.
    const allowFocus = ownsRunFocus();
    setRunError(error); setEnterInputs(true);
    setRunFocus({ id: ++focusSeq.current, kind: error ? 'error' : 'open', allowFocus });
  };
  const closeInputs = () => {
    setEnterInputs(false); setPartTarget(null); setStandaloneNode(null); setStandaloneInputs({});
  };
  const cancelInputs = (restoreFocus = true) => {
    if (latest.current.startingRun) return;
    invalidateLaunch();
    const seq = runSeq.current;
    closeInputs();
    if (!restoreFocus) return;
    const restore = () => {
      if (runSeq.current !== seq) return;
      const invoker = runInvokerRef.current;
      const target = invoker?.isConnected ? invoker : toolbarRunRef.current;
      target?.scrollIntoView?.({ block: 'nearest' });
      target?.focus?.();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    else restore();
  };
  const jumpToFirstProblem = () => {
    if (enterInputs || waitingLaunch) cancelInputs(false);
    const target = problemTarget(report.problems[0], workflow, '(inline)');
    setFocusRequest({ id: ++focusReqSeq.current, ...(target || { showReport: true }) });
  };
  const replace = (node, back = null, focusStep) => {
    invalidateLaunch();
    closePreview();
    editorSelectionRef.current = [];
    setStepRunHidden(false);
    navSeq.current++;
    docId.current++;
    latest.current.drafts = {};
    setFocusRequest(focusStep && Object.hasOwn(node.workflow.steps || {}, focusStep)
      ? { id: ++focusReqSeq.current, nodeId: handle(['steps', focusStep]) } : null);
    setRunPath([]); setFromEditor(false);
    setDrafts({});
    dispatch({ type: 'reset', value: node.workflow });
    setOpened(previous => ({ name: node.name, version: node.version, workflow: node.workflow, key: previous.key + 1 }));
    setDiskChange(null); setDismissedDiskVersion('');
    setRunId(''); setRecord(null); setStepRun(null); setInspectedNode(null); setReturnTo(null); closeInputs(); setScreen('Canvas'); setRunInputs({}); setRunError(''); setPendingSource(null); setReturnRun(back);
  };
  const confirmReplace = (loaded, { back, focusStep, startNav, startDoc, startCatalog, startKey = null, requireDiskChange = false }) => {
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
      replace(loaded, back, focusStep);
    }, () => {
      if (docId.current === startDoc && latestCatalog.current !== startCatalog) reconcileOpen(latestCatalog.current);
    });
  };
  const validWorkflowNode = (node, name) => !!node && !node.problem && node.name === name && !!node.workflow && !!node.version;
  const loadWorkflow = async (name, { back, focusStep, reload = false } = {}) => {
    const startKey = reload ? latest.current.opened.key : null;
    const startNav = ++navSeq.current, startDoc = docId.current, startCatalog = latestCatalog.current;
    const stale = () => navSeq.current !== startNav || docId.current !== startDoc
      || reload && latest.current.opened.key !== startKey;
    let node, showError;
    try {
      for await (node of call(op.show, name)) {}
    } catch (error) { showError = error; }
    if (stale()) return;
    // A cycle can prevent show from describing an otherwise editable workflow.
    if (showError || !node || !validWorkflowNode(node, name) && !reload && latest.current.opened.name !== name) {
      try {
        for await (const nodes of call(op.nodes)) node = nodes.find(item => item.name === name);
      } catch (error) {
        if (stale()) return;
        if (!reload) throw error;
        setDiskChange({ name, version: '', kind: 'broken' });
        return;
      }
    }
    if (stale()) return;
    if (validWorkflowNode(node, name)) {
      confirmReplace(node, { back, focusStep, startNav, startDoc, startCatalog, startKey, requireDiskChange: reload });
    } else if (latest.current.opened.name === name && latest.current.opened.version) {
      setDiskChange({ name, version: '', kind: node ? 'broken' : 'deleted' });
    } else throw showError || new Error('"' + name + '" is not an editable workflow.');
  };
  const inspectWorkflow = name => perform(async () => {
    if (startingRun) return;
    blurEditor();
    clearInputsLookup();
    const seq = ++navSeq.current;
    try {
      for await (const node of call(op.show, name)) {
        if (seq !== navSeq.current) return;
        if (!node?.workflow) throw new Error('This node has no workflow to inspect.');
        runSeq.current++;
        closeInputs(); setRunRequest(null); setReturnTo(null); setFocusRequest(null);
        setInspectedNode({ name, workflow: node.workflow });
        setRunId(''); setRecord(null); setScreen('Canvas');
      }
    } catch (error) { if (seq === navSeq.current) throw error; }
  }, 'open');
  const closeInspection = () => {
    navSeq.current++;
    if (enterInputs || loadingInputs) cancelInputs();
    setInspectedNode(null);
  };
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
    let active = true, stream, timer, lastRev = null, lastRuns = null;
    const connect = async () => {
      let first = true;
      try {
        stream = call(op.watch);
        for await (const event of stream) {
          if (!active) return;
          const nextRev = event?.revision || '';
          const runs = event?.runs ?? 0;
          if (runs !== lastRuns) {
            lastRuns = runs;
            setRunsRev(runs);
          }
          if (first && lastRev !== null) setReconnectSeq(seq => seq + 1);
          if (first || nextRev !== lastRev) {
            invalidateSecrets();
            lastRev = nextRev;
            setRevision(nextRev);
            refreshCatalog(true);
          }
          first = false;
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
  const installPlugin = pluginChangeHandler({ perform, setLog: setInstallLog, onCatalogChanged: refreshCatalog });
  const addPluginFromCanvas = source => inspectSourceWith({
    source, perform, ask, canConfirm, setDraft: setPluginDraft, setSourceError: setError,
    install: (value, plugin) => installPlugin(op.add, value, plugin),
  });
  const retireRun = useCallback(id => {
    setStepRun(previous => previous?.id === id ? { ...previous, record: null, removed: true, followError: '', error: '' } : previous);
  }, []);
  const failRun = useCallback((message, error) => {
    if (latest.current.runId !== runId || latest.current.screen !== 'Canvas') return;
    if (!message && !error) { setFollowFailure(null); setError(''); return; }
    if (error?.kind === 'not_found') {
      retireRun(runId);
      setRecord(null);
    } else if (error?.kind === 'corrupt') {
      setRecord(null);
      setStepRun(previous => previous?.id === runId ? null : previous);
    } else if (latest.current.record) {
      setError(message);
      return;
    }
    setFollowFailure({ id: runId, kind: error?.kind, message });
  }, [runId, retireRun]);
  useReply(runId && screen === 'Canvas' && op['runs follow'], [runId], setRecord, failRun);
  const receiveStepRun = useCallback(next => setStepRun(previous => {
    if (!previous || previous.removed || previous.id !== next.id) return previous;
    const updated = { ...previous, record: next, followError: '' };
    if (!previous.provisional) return updated;
    return { ...updated, provisional: false, step: next.step || '', snapshot: next.workflow ? content(next.workflow) : previous.snapshot };
  }), []);
  const failStepRun = useCallback((message, error) => {
    if (stepRun?.id && error?.kind === 'not_found') retireRun(stepRun.id);
    else if (message) setStepRun(previous => previous && !previous.removed && previous.id === stepRun?.id ? { ...previous, followError: message } : previous);
  }, [stepRun?.id, followRetry, retireRun]);
  useReply(liveActive && screen === 'Canvas' && !runId ? op['runs follow'] : null, [stepRun?.id], receiveStepRun, failStepRun);
  const retryFollow = () => {
    setStepRun(previous => previous && { ...previous, followError: '' });
    setFollowRetry(count => count + 1);
  };
  const write = (name, repairVersion = '') => {
    const pendingNaming = latest.current.naming;
    const snapshot = pendingNaming?.workflow || latest.current.workflow, basedOn = latest.current.opened, isSaveAs = !!pendingNaming;
    saveInFlight.current = true;
    return perform(async () => {
      try {
        let saved;
        for await (const node of call(op.save, name, isSaveAs ? repairVersion : basedOn.version, snapshot)) saved = node;
        if (pendingNaming?.replace) await pendingNaming.replace(saved.name);
        else if (latest.current.opened.key === basedOn.key) {
          latest.current.opened = { ...latest.current.opened, name: saved.name, version: saved.version, workflow: snapshot };
          setOpened(prev => prev.key === basedOn.key ? { ...prev, name: saved.name, version: saved.version, workflow: snapshot } : prev);
          setDiskChange(null);
          setDismissedDiskVersion('');
        }
        setNaming(null);
        return saved;
      } finally {
        saveInFlight.current = false;
        refreshCatalog(true);
      }
    }, 'save');
  };
  const saveNamed = event => {
    event.preventDefault();
    if (saveInFlight.current) return;
    const cleanName = name.trim().replace(/\.flow$/, '');
    const broken = catalog.find(node => node.name === cleanName && node.problem && node.version);
    if (!broken) return write(name.trim());
    ask('Replace broken workflow?', <><p className="problem">{broken.problem}</p>
      <p>Saving will replace the contents of {cleanName}.flow with this workflow.</p></>, 'Replace workflow', () => write(name.trim(), broken.version));
  };
  const saveAs = (getWorkflow = () => latest.current.workflow, replace) => {
    if (!(screen === 'Canvas' && inspectedNode) && !valid()) return;
    setName(''); setError(''); setNaming({ workflow: getWorkflow(), replace });
  };
  const save = () => {
    if (!latest.current.opened.name) return saveAs();
    if (valid()) write(latest.current.opened.name);
  };
  const launch = (action, name = 'run') => {
    if (latest.current.startingRun) return;
    latest.current.startingRun = true;
    clearInputsLookup();
    setRunError('');
    return perform(action, name);
  };
  const run = (seq, overrideValues) => {
    if (latest.current.liveActive || runSeq.current !== seq) return;
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    // Once dispatched, the run belongs to this editor even if history opens.
    const isStale = () => latest.current.opened.key !== curOpened.key;
    const hasConflict = !!latest.current.diskChange && latest.current.diskChange.name === curOpened.name;
    const useSaved = !!curOpened.version && !hasConflict && content(curWorkflow) === content(curOpened.workflow);
    const target = useSaved ? curOpened.name : curWorkflow;
    const basedOn = useSaved ? curOpened.version : '';
    const curValues = overrideValues ?? inputValues(curWorkflow, latest.current.runInputs);
    return launch(async () => {
      try {
        for await (const id of call(op.run, target, curValues, curOpened.name || 'Unsaved workflow', basedOn)) {
          if (isStale()) return;
          closeInputs();
          setStepRunHidden(false);
          setStepRun({ id, step: '', snapshot: content(curWorkflow), record: null, error: '' });
        }
      } catch (error) {
        if (isStale()) return;
        if (error?.kind === 'conflict') refreshCatalog(true);
        setPartTarget(null); showInputs(error);
      }
    });
  };
  const startStandalone = (node, inputs, seq) => launch(async () => {
    try {
      const origin = inspectedNode ? { kind: 'inspect', node: inspectedNode } : { kind: 'editor' };
      for await (const id of call(op.run, node.name, inputs, node.name, node.version || '')) {
        if (seq === runSeq.current) showRun(id, null, origin);
      }
    } catch (error) {
      if (seq !== runSeq.current) return;
      if (error?.kind === 'conflict') {
        refreshCatalog(true);
        closeInputs();
        setError(error.message + ' Review the updated workflow before running it again.');
        return;
      }
      if (!Object.keys(node.inputs || {}).length) throw error;
      showInputs(error);
    }
  });
  const rememberInvoker = invoker => {
    runInvokerRef.current = invoker || (document.activeElement !== document.body && document.activeElement) || toolbarRunRef.current;
  };
  const runStandaloneNode = (name, invoker) => {
    if (latest.current.startingRun) return;
    rememberInvoker(invoker);
    blurEditor();
    clearInputsLookup();
    const seq = ++runSeq.current, nav = ++navSeq.current, startRevision = latest.current.revision;
    const stale = () => seq !== runSeq.current || nav !== navSeq.current || latest.current.revision !== startRevision;
    closeInputs(); setRunRequest(null);
    return perform(async () => {
      try {
        for await (const node of call(op.show, name)) {
          if (stale()) return;
          if (!Object.keys(node.inputs || {}).length) return startStandalone(node, {}, seq);
          const previous = await loadPreviousInputs(name, stale);
          if (stale()) return;
          setRunId(''); setRecord(null);
          setStandaloneInputs(inputValues(node, previous));
          setStandaloneNode(node); showInputs();
        }
      } catch (error) { if (!stale()) throw error; }
    }, 'inputs', { standalone: true, seq });
  };
  const dismissStepRun = () => {
    setStepRunHidden(liveActive);
    if (!liveActive) setStepRun(null);
  };
  const stopLiveRun = () => {
    if (!liveActive || stoppingLiveRun) return;
    return perform(async () => {
      for await (const _ of call(op['runs stop'], stepRun.id)) {}
    }, 'stop live');
  };
  const startPart = (stepName, partValues, seq) => {
    if (latest.current.liveActive || runSeq.current !== seq) return;
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    const curReport = latest.current.report;
    const curEditing = latest.current.editing;
    const isStale = () => latest.current.opened.key !== curOpened.key;
    const hasConflict = !!latest.current.diskChange && latest.current.diskChange.name === curOpened.name;
    const isSavedClean = !!curOpened.name && !!curOpened.version && !hasConflict && content(curWorkflow) === content(curOpened.workflow)
      && !(curEditing && document.querySelector(editor + ' :is([data-draft="true"], :invalid)'));
    const target = isSavedClean ? curOpened.name : curWorkflow;
    const basedOn = isSavedClean ? curOpened.version : '';
    return launch(async () => {
      try {
        for await (const id of call(op['run part'], target, stepName, partValues, curOpened.name || 'Unsaved workflow', basedOn)) {
          if (isStale()) return;
          setEnterInputs(false); setPartTarget(null);
          setStepRunHidden(false);
          setStepRun({ id, step: stepName, snapshot: content(curWorkflow), record: null, error: '' });
        }
      } catch (error) {
        if (isStale()) return;
        if (error?.kind === 'conflict') refreshCatalog(true);
        const needed = upstreamInputs(curWorkflow, stepName, curReport);
        if (isPartInputError(error, needed)) { setPartTarget(stepName); showInputs(error); }
        else {
          setEnterInputs(false); setPartTarget(null); setRunError('');
          setStepRunHidden(false);
          setStepRun({ id: '', step: stepName, snapshot: content(curWorkflow), record: null, error: formatPartError(error.message) });
        }
      }
    }, 'run part');
  };
  const runTo = (stepName, invoker) => {
    if (latest.current.startingRun || latest.current.liveActive) return;
    rememberInvoker(invoker);
    blurEditor();
    const doc = content(latest.current.workflow);
    if (latest.current.checkedDocument === doc && latest.current.checkedRevision === revision && !validPart(stepName, false)) return;
    clearInputsLookup();
    navSeq.current++;
    setRunRequest({ choice: 'part', step: stepName, seq: ++runSeq.current, document: doc });
  };
  const inputLookupStale = (seq, stepName = '') => {
    const { opened, workflow, revision } = latest.current;
    const startNav = navSeq.current, startDoc = content(workflow);
    return () => runSeq.current !== seq || latest.current.opened.key !== opened.key || navSeq.current !== startNav
      || latest.current.revision !== revision || content(latest.current.workflow) !== startDoc || hasActiveDraft(stepName);
  };
  const executePartRequest = (stepName, skipPrompt, seq) => {
    if (latest.current.startingRun || latest.current.liveActive) return;
    const curWorkflow = latest.current.workflow;
    const curOpened = latest.current.opened;
    const curReport = latest.current.report;
    const isStale = inputLookupStale(seq, stepName);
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
        const previous = curOpened.version ? await loadPreviousInputs(curOpened.name, isStale) : {};
        if (isStale()) return;
        const upstream = Object.fromEntries(Object.entries(historyInputs(previous)).filter(([key]) => needed.includes(key)));
        setRunInputs(current => ({ ...upstream, ...inputValues(latest.current.workflow, current) }));
        setPartTarget(stepName); showInputs();
      }, 'inputs', runRequest);
      return;
    }
    const partValues = Object.fromEntries(needed.filter(inputName => Object.hasOwn(curValues, inputName)).map(inputName => [inputName, curValues[inputName]]));
    startPart(stepName, partValues, seq);
  };
  const requestInputs = (seq, openOnly = false) => {
    if (runSeq.current !== seq || latest.current.startingRun) return;
    const { workflow, opened, runInputs } = latest.current;
    const curValues = inputValues(workflow, runInputs);
    if (standaloneNode) closeInputs();
    if (!openOnly && firstMissingRequiredInput(workflow.inputs, curValues) === undefined) return run(seq, curValues);
    const prompt = () => { setPartTarget(null); showInputs(); };
    if (!opened.version || prefilledKeyRef.current === opened.key) return prompt();
    const isStale = inputLookupStale(seq);
    return perform(async () => {
      const previous = await loadPreviousInputs(opened.name, isStale);
      if (isStale()) return;
      prefilledKeyRef.current = opened.key;
      setRunInputs({ ...historyInputs(previous), ...inputValues(workflow, latest.current.runInputs) });
      prompt();
    }, 'inputs', { seq });
  };
  const openWorkflowInputs = event => {
    if (startingRun || loadingInputs) return;
    if (enterInputs && !partTarget && !standaloneNode) return cancelInputs();
    rememberInvoker(event?.currentTarget);
    blurEditor();
    navSeq.current++;
    setRunRequest(null);
    return requestInputs(++runSeq.current, true);
  };
  const requestRun = (choice = 'inputs') => {
    const includeForm = choice === 'start' || (latest.current.enterInputs && !latest.current.standaloneNode);
    if (latest.current.startingRun || latest.current.liveActive || !valid(includeForm) || latest.current.runDisabled) return;
    clearInputsLookup();
    navSeq.current++;
    setRunRequest({ choice, seq: ++runSeq.current, document: content(latest.current.workflow) });
  };
  useEffect(() => {
    if (!runRequest) return;
    if (screen !== 'Canvas' || runRequest.document !== content(workflow)) { setRunRequest(null); return; }
    if (checked.document !== runRequest.document || (checked.revision ?? '') !== revision) return;
    setRunRequest(null);
    const isPart = runRequest.choice === 'part' || runRequest.choice === 'part-start';
    if (hasActiveDraft(runRequest.step)) return;
    if (isPart) {
      if (!checked.error) executePartRequest(runRequest.step, runRequest.choice === 'part-start', runRequest.seq);
    } else if (!checked.error && !report.problems.length) {
      if (runRequest.choice === 'start') run(runRequest.seq); else requestInputs(runRequest.seq);
    }
  }, [runRequest, checked, revision, workflow, screen]);
  const closePreview = () => {
    previewSeq.current++;
    setPreview(null);
  };
  const changeRunPath = path => {
    if (preview && previewLocked()) return;
    closePreview();
    setRunPath(path);
  };
  const dismissPreview = () => { if (!previewLocked()) closePreview(); };
  const showRun = (id, editor = null, origin = null, initialPath = [], seedRecord = null) => {
    const active = document.activeElement;
    focusBack.current = latest.current.enterInputs && (!active || active === document.body || !!active.closest?.('#run-inputs'));
    navSeq.current++; invalidateLaunch();
    closePreview(); setReturnRun(null); setPendingSource(null); setRunPath(initialPath);
    setFromEditor(editor === latest.current.opened.key); setReturnTo(origin);
    closeInputs(); setInspectedNode(null); setFocusRequest(null);
    setFollowFailure(null);
    setRecord(previous => seedRecord || (previous?.id === id ? previous : null)); setRunId(id); setScreen('Canvas');
  };
  const openFullRun = (id, path = []) => {
    const { startingRun, stepRun } = latest.current;
    if (startingRun || stepRun?.removed && stepRun.id === id) return;
    showRun(id, opened.key, { kind: 'editor' }, path, stepRun?.id === id ? stepRun.record : null);
  };
  const openSource = (id, launched = false) => {
    // The previous run may have finished while its full record was open.
    if (fromEditor && record) receiveStepRun(record);
    showRun(id, fromEditor ? opened.key : null, fromEditor ? { ...returnTo, launched } : returnTo);
  };
  const openInEditor = () => {
    const target = innerTarget || record;
    if (pending.includes('open') || !target?.workflow) return;
    const back = { id: record.id, sameWorkflow: !innerEntry };
    const step = trail.at(-1)?.path[innerEntry?.path.length ?? 0]
      || Object.keys(target.steps || {}).find(key => ['failed', 'interrupted'].includes(target.steps[key]?.state));
    if (innerTarget || !record.unsaved && catalog.some(node => node.name === record.node && node.version && !node.problem)) {
      return perform(() => loadWorkflow(target.node, { back, focusStep: step }), 'open');
    }
    leave(() => replace({ name: '', version: '', workflow: record.workflow }, back, step));
  };
  const backToEditing = () => {
    if (backDisabled) return;
    closePreview();
    if (!returnTo && !fromEditor && record?.workflow) return openInEditor();
    if (runMissing || returnTo?.kind === 'runs') setScreen('Runs');
    else if (returnTo?.kind === 'when') setScreen('When');
    else if (returnTo?.kind === 'inspect') setInspectedNode(returnTo.node);
    const provisional = !record && returnTo?.launched && !runMissing && runFailure?.kind !== 'corrupt';
    if (fromEditor && runId && (record?.workflow || provisional)) {
      if (stepRun?.id === runId) {
        if (record) receiveStepRun(record);
      } else if (!liveActive) {
        setStepRunHidden(false);
        setStepRun({ id: runId, step: record?.step || '', snapshot: record ? content(record.workflow) : '', provisional, record, error: '' });
      }
    }
    setRunId(''); setRecord(null); setFollowFailure(null); setReturnTo(null); setRunPath([]); setFromEditor(false);
  };
  const useValue = path => {
    setPendingSource(path);
    backToEditing();
  };
  const runAgain = () => {
    if (latest.current.againPending || previewLocked() || latest.current.preview || latest.current.runId !== record.id) return;
    latest.current.againPending = true;
    const nav = navSeq.current;
    return perform(async () => {
      for await (const id of call(op['runs again'], record.id)) {
        if (nav !== navSeq.current || latest.current.screen !== 'Canvas' || latest.current.runId !== record.id) return;
        openSource(id, true);
      }
    }, 'again');
  };
  const missingPreviewSource = useCallback(id => {
    setPreview(current => current?.source?.run === id && !current.missingSource ? { ...current, missingSource: true } : current);
  }, []);
  const from = (step, start = false, repeatAll = runPath.length > 0) => {
    const sourceRunId = record?.id;
    if (latest.current.againPending || !sourceRunId || latest.current.runId !== sourceRunId) return;
    if (start && (previewLocked() || preview?.missingSource || preview?.source?.run !== sourceRunId || latest.current.preview !== preview)) return;
    const seq = ++previewSeq.current;
    const stale = () => previewSeq.current !== seq || latest.current.runId !== sourceRunId;
    return perform(async () => {
      try {
        for await (const value of call(op['runs from'], sourceRunId, step, start)) {
          if (stale()) return;
          if (start) openSource(value, true);
          else if (value?.source?.run === sourceRunId) setPreview({ ...value, repeatAll });
          else closePreview();
          return;
        }
        if (!stale()) closePreview();
      } catch (error) {
        if (stale()) return;
        if (start && error?.kind === 'not_found') return missingPreviewSource(sourceRunId);
        if (!start) closePreview();
        throw error;
      }
    }, 'from:' + seq);
  };
  const saveAndRefreshPreview = async () => {
    if (!valid() || saveInFlight.current) return;
    const seq = previewSeq.current;
    const saved = await write(opened.name);
    if (saved && previewSeq.current === seq && latest.current.runId === runId && latest.current.opened.key === opened.key && !dirty()) await from(preview.source.step, false, preview.repeatAll);
  };
  useEffect(() => {
    const warn = event => { if (dirty()) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const idle = () => screen === 'Canvas' && !runId && !inspectedNode && ownsPage();
  const navigate = name => {
    if (!runId && !valid()) return false;
    closePreview();
    if (name !== 'Canvas') setFollowFailure(null);
    navSeq.current++; setFocusRequest(null); setScreen(name);
    if (name === 'Secrets') setSecretPreset(null);
    return true;
  };
  const openSecrets = (name = '') => {
    if (navigate('Secrets') && typeof name === 'string' && name) setSecretPreset({ id: ++presetSeq.current, name });
  };
  const openTriggerFromRun = (node, inputs) => {
    const load = () => {
      if (!navigate('When')) return;
      setWhenComposerOpen(true);
      setWhenPreset({ id: ++presetSeq.current, node, inputs });
    };
    if (!hasTriggerDraft(whenDraft, whenFieldDrafts)) return load();
    ask('Replace trigger form?', 'Using the inputs from this run replaces your current trigger draft.', 'Replace', load);
  };
  const submitInputs = form => {
    blurEditor();
    if (!latest.current.startingRun && !runButton.current?.disabled) form?.requestSubmit();
  };
  const inputKeyDown = event => {
    if (event.key !== 'Enter' || event.defaultPrevented || event.nativeEvent?.isComposing || owner()) return;
    if (event.target.tagName !== 'INPUT' || event.target.closest?.('[role="combobox"], .box-picker-menu input')) return;
    event.preventDefault();
    if (event.repeat || event.shiftKey || event.altKey) return;
    // The window shortcut handler skips prevented events, so handle Mod+Enter here too.
    if ((event.ctrlKey || event.metaKey) && shortcut(event, true) !== 'run') return;
    submitInputs(event.currentTarget);
  };
  useEffect(() => {
    if (!waitingLaunch || screen !== 'Canvas') return;
    // Cancel before the canvas can claim Escape for its selection.
    const cancelLaunch = event => {
      if (event.key !== 'Escape' || event.defaultPrevented || owner()) return;
      event.preventDefault();
      cancelInputs();
    };
    window.addEventListener('keydown', cancelLaunch, true);
    return () => window.removeEventListener('keydown', cancelLaunch, true);
  }, [waitingLaunch, screen]);
  useShortcuts({
    close: (event, typed) => {
      if (owner()) return false;
      if (screen === 'Canvas' && (enterInputs || waitingLaunch)) { cancelInputs(); return; }
      if (typed) event.target.blur();
      else if (error) setError('');
      else if (guide) setGuide(false);
      else if (screen === 'Canvas' && inspectedNode) closeInspection();
      else if (screen === 'Canvas' && runId) { if (runPath.length) changeRunPath(runPath.slice(0, -1)); else backToEditing(); }
      else return false;
    },
    screen: event => { if (owner()) return false; navigate(screens[Number(event.code.slice(-1)) - 1]); },
    save: () => { if (idle()) press(() => saveButton.current?.click()); },
    run: event => {
      if (event?.repeat || latest.current.startingRun) return;
      if (screen === 'Canvas' && enterInputs && !runId) {
        if (owner()) return false;
        submitInputs(runButton.current?.form);
      } else if (idle()) {
        rememberInvoker();
        press(() => requestRun());
      }
    },
    undo: () => { if (idle() && !enterInputs) press(() => dispatch({ type: 'undo' })); else return false; },
    redo: () => { if (idle() && !enterInputs) press(() => dispatch({ type: 'redo' })); else return false; },
    help: () => { if (!ownsPage()) return false; setKeys(true); },
  });
  const removeWorkflow = ({ name, version }) => ask('Remove workflow?', 'Remove “' + name + '.flow” from this project? This cannot be undone.',
    'Remove workflow', () => perform(async () => {
      try {
        for await (const _ of call(op['workflow remove'], name + '.flow', version)) {}
      } catch (error) {
        if (error?.kind === 'conflict') refreshCatalog(true);
        throw error;
      }
      await refreshCatalog(true);
    }, 'workflow remove:' + name));
  const catalogActions = {
    onRemoveWorkflow: removeWorkflow, removingWorkflows: pending,
    runInputsOpen: !runId && enterInputs, canvasCovered: !runId && enterInputs && narrow,
    availablePlugins, onAddPlugin: addPluginFromCanvas, onInspect: inspectWorkflow, onRunNode: runStandaloneNode,
    onOpen: name => perform(() => loadWorkflow(name), 'open'), opening: pending.includes('open'),
  };
  const cancelInputLookup = () => {
    const { startingRun, loadingInputs, runRequest, standaloneNode } = latest.current;
    if (!standaloneNode && !startingRun && (loadingInputs || runRequest)) invalidateLaunch();
  };
  const changeInputs = (inputName, next) => {
    cancelInputLookup();
    if (!standaloneNode && next === undefined) clearedInputsRef.current.add(inputName);
    const change = standaloneNode ? setStandaloneInputs : setRunInputs;
    change(current => set(current, [inputName], next));
    setRunError('');
  };
  // Text and JSON fields may keep a local draft until blur.
  const runFields = names => <div className="run-fields" onInputCapture={cancelInputLookup}>{names.map(inputName => {
    const declaration = inputNode.inputs?.[inputName];
    const port = standaloneNode ? declaration : workflowDescription(report)?.inputs?.[inputName] || declaration;
    const fallback = declaration?.default;
    const required = fallback === undefined && !declaration?.optional;
    return <div className="port" key={inputName} data-input={inputName}>
      {required && <small>Required</small>}
      <Field label={inputName} availablePlugins={availablePlugins} onAddPlugin={addPluginFromCanvas} ownerName={standaloneNode?.name || ''}
        workflowDefinition={runDefinition} path={standaloneNode ? ['steps', 'run', 'in', inputName] : []}
        port={port} value={values[inputName]} required={required && values[inputName] === undefined} onChange={next => changeInputs(inputName, next)}
        catalog={catalog} revision={revision} onManageSecrets={openSecrets} onOpenPlugins={() => navigate('Plugins')} references={false} />
      {fallback !== undefined && <div className="input-default"><small>Default</small><Value value={fallback} port={port} /></div>}
      {messages.filter(message => message.input === inputName).map((message, i) => <p className="problem" key={i}>{message.message}<DiagnosticAction message={message.message} onSecrets={openSecrets} onPlugins={() => navigate('Plugins')} /></p>)}
    </div>;
  })}</div>;
  const visit = navSeq.current, composer = whenDraftRef.current;
  const finishedTrigger = (submitted, removed) => {
    // The composer outlives the When screen. Never reset a later editing session.
    if (removed) {
      if (!composer.editing || whenDraftRef.current.editing?.session !== composer.editing.session) return false;
    } else if (whenDraftRef.current !== composer || composer.draft !== submitted
      || !composer.editing && latest.current.screen === 'When' && navSeq.current !== visit) return false;
    setWhenEditing(null);
    setWhenDraft(triggerDraft());
    setWhenFieldDrafts({});
    setWhenComposerOpen(false);
    return true;
  };
  return <main>
    <header className="app-header"><a className="brand" href="#" onClick={event => event.preventDefault()}>iNode<span>Local workflows</span></a>
      <nav>{screens.map((name, index) => <button key={name} title={tip('screen', name, undefined, index)} className={screen === name ? 'active' : 'quiet'} onClick={() => navigate(name)}>{name}</button>)}</nav>
      <div className="row"><button className="help-toggle quiet" title={tip('help')} onClick={() => setKeys(true)}>Shortcuts</button>
        <button className={guide ? 'active' : 'quiet'} aria-expanded={!!guide} onClick={() => setGuide(!guide)}>Guide</button></div>
    </header>
    {error && !naming && <div className="notice problem" role="alert"><span>{error}<DiagnosticAction message={error} onSecrets={openSecrets} onPlugins={() => navigate('Plugins')} /></span><button className="quiet" onClick={() => setError('')} title={tip('close', 'Close')}><Icon name="close" />Close</button></div>}
    <div className="page-content">{screen === 'Canvas' ? <div className="workspace">
      <section className="work"><div className={'toolbar ' + (runId ? 'run-bar' : inspectedNode ? 'read-only-bar' : '')}>
        {runId ? <>
          <div><small>Recorded run · Read-only</small>
            {trail.length ? <nav className="run-trail" aria-label="Run path">{trail.map((entry, i) => {
              const label = i === 0 && record?.step ? record.node + ' · ' + record.step : entry.label;
              return <span key={i}>
                {i > 0 && <span aria-hidden="true">›</span>}{i === trail.length - 1 ? <strong aria-current="page">{label}</strong>
                  : <button className="quiet" onClick={() => changeRunPath(entry.path)}>{label}</button>}
              </span>;
            })}</nav> : runMissing ? <strong className="removed-tag">Removed</strong> : <strong>{runFailure ? 'Cannot open run' : 'Opening run…'}</strong>}
            {runPath.length > 0 && shown && <strong>{shown.step ? shown.node + ' · ' + shown.step : shown.node}</strong>}
            {shown && <small>{shown.started ? 'Started ' + new Date(shown.started).toLocaleString() : 'Not started'}</small>}</div>
          {shown && <span className={'state ' + shown.state}>{shown.state}</span>}
          {shown && <Duration record={shown} />}
          <button ref={backToEditingRef} className="primary" title={tip('close', backLabel)} disabled={backDisabled} onClick={backToEditing}>{backLabel}</button>
          {(returnTo?.kind === 'runs' || returnTo?.kind === 'when' || (innerTarget && innerTarget.node !== opened.name)) && (record?.workflow || innerTarget) &&
            <button type="button" disabled={pending.includes('open')} onClick={openInEditor}>{innerTarget ? `Open ${innerTarget.node} in editor` : 'Open in editor'}</button>}
          {enclosingStep && <button type="button" disabled={previewPending || againPending || !!preview} onClick={() => from(enclosingStep)}>{`Run from ${enclosingStep}`}</button>}
          {!runPath.length && <>
          {record?.state === 'done' && !record.step && !record.unsaved && catalog.some(node => node.name === record.node && node.version && !node.problem) &&
            <button type="button" onClick={() => openTriggerFromRun(record.node, record.inputs || {})}>Run without you…</button>}
          {record && record.state !== 'running' && record.state !== 'waiting' && <button disabled={againPending || previewPending || !!preview}
            onClick={runAgain}>{againPending ? 'Starting…' : 'Run again'}</button>}
          {(record?.state === 'running' || record?.state === 'waiting') && <button disabled={pending.includes('stop')} onClick={() => perform(async () => {
            for await (const _ of call(op['runs stop'], record.id)) {}
          }, 'stop')}>{pending.includes('stop') ? 'Stopping…' : 'Stop run'}</button>}
          {record?.workflow && record.finished && <small>Select a step to inspect it or Run from here.</small>}
          </>}
        </> : inspectedNode ? <>
          <div><small>Plugin workflow · Read-only</small><strong>{inspectedNode.name}</strong></div>
          <button className="primary" disabled={pending.includes('save')} onClick={() => saveAs(() => inspectedNode.workflow, async savedName => {
            await loadWorkflow(savedName);
            return true;
          })}>Save a copy</button>
          <button title={tip('close', 'Back to editing')} onClick={closeInspection}>Back to editing</button>
        </> : <>
          <button className="quiet" onClick={() => leave(() => replace({ name: '', version: '', workflow: empty }))}>New</button>
          <button aria-label="Undo" title={tip('undo')} disabled={!edits.past.length} onClick={() => dispatch({ type: 'undo' })}><Icon name="undo" /></button>
          <button aria-label="Redo" title={tip('redo')} disabled={!edits.future.length} onClick={() => dispatch({ type: 'redo' })}><Icon name="redo" /></button>
          {returnRun && <button disabled={unsaved || startingRun} title={unsaved ? 'Save changes first' : undefined}
            onClick={() => returnRun.sameWorkflow ? openFullRun(returnRun.id) : showRun(returnRun.id, null, { kind: 'editor' })}>Back to run</button>}
          <strong>{opened.name || 'New workflow'}</strong>
          <input className="toolbar-description" aria-label="Workflow description" placeholder="Add a description…" value={workflow.doc || ''} onFocus={() => { descriptionVisit.current = {}; }} onBlur={() => flushCheck.current?.()}
            onChange={event => { const value = event.target.value; setWorkflow(current => set(current, ['doc'], value), descriptionVisit.current); }} />
          <span className="save-state">{unsaved ? 'Unsaved' : opened.version ? 'Saved' : 'Not saved'}</span>
          {stepRun && <div className="live-run-bar">
            <span className={'live-status state ' + liveState} role="status">{liveState}</span>
            {stepRun.record && <Duration record={stepRun.record} />}
            {stepRunHidden && <button type="button" onClick={() => setStepRunHidden(false)}>Show result</button>}
            {stepRun.followError && <button type="button" title={stepRun.followError} onClick={retryFollow}>Retry follow</button>}
            {liveActive &&
              <button type="button" disabled={stoppingLiveRun} onClick={stopLiveRun}>{stoppingLiveRun ? 'Stopping…' : 'Stop'}</button>}
            {stepRun.id && !stepRun.removed && <button type="button" disabled={startingRun} onClick={() => openFullRun(stepRun.id)}>Open full run</button>}
          </div>}
          <button ref={saveButton} title={tip('save')} disabled={pending.includes('save')} onClick={save}>{pending.includes('save') ? 'Saving…' : 'Save'}</button>
          {fresh && report.problems.length > 0 && <button type="button" className="quiet toolbar-problems" onClick={jumpToFirstProblem}>{report.problems.length} {report.problems.length === 1 ? 'problem' : 'problems'}</button>}
          {inputCount > 0 && <button type="button" className="quiet toolbar-inputs" aria-expanded={enterInputs && !partTarget && !standaloneNode}
            disabled={startingRun || loadingInputs} onClick={openWorkflowInputs}>Inputs ({inputCount})</button>}
          <button ref={toolbarRunRef} type="button" title={tip('run', liveActive ? runReason : checked.error || runReason || 'Run')} className="primary"
            disabled={runDisabled} onClick={event => {
              rememberInvoker(event?.currentTarget || toolbarRunRef.current);
              requestRun();
            }}>
            <Icon name="run" />{pending.includes('run') ? 'Starting…' : loadingInputs ? 'Loading inputs…' : 'Run'}
          </button>
        </>}
      </div>
        {!runId && !inspectedNode && blockingDrafts.map(([id, entry]) => {
          const target = draftTarget(entry.path, workflow, id);
          return <div className="notice draft-warning" role="status" key={id}>
            <span>Preserved draft for {entry.path?.join('.')}: <code>{entry.text}</code>{entry.error ? ' · ' + entry.error : ''}</span>
            <div className="row">
              {target && <button type="button" onClick={() => setFocusRequest({ id: ++focusReqSeq.current, ...target })}>Resume editing</button>}
              <button type="button" className="quiet" onClick={async () => {
                try { await navigator.clipboard.writeText(entry.text); setCopiedDraft(entry); }
                catch (error) { setCopiedDraft(null); setError(error.message); }
              }}>{copiedDraft === entry ? 'Copied' : 'Copy draft'}</button>
              <button type="button" className="quiet" onClick={() => updateDraft(id, null)}>Discard draft</button>
            </div>
          </div>;
        })}
        {!runId && !inspectedNode && diskBanner && <div className="notice disk-change" role="status">
          <span>{diskBanner.kind === 'changed' ? `${diskBanner.name} changed on disk.`
            : diskBanner.kind === 'deleted' ? `${diskBanner.name} was removed on disk.`
            : `${diskBanner.name} on disk has errors and could not be loaded.`}</span>
          <div className="row">
            {diskBanner.kind === 'changed' ? <button type="button" onClick={() => perform(() => loadWorkflow(diskBanner.name, { reload: true }), 'open')}>Reload from disk</button>
              : <button type="button" onClick={() => saveAs()}>Save as</button>}
            <button type="button" className="quiet" onClick={() => setDismissedDiskVersion(diskKey(diskBanner))}>Dismiss</button>
          </div>
        </div>}
        {shown?.error && <div className="notice problem"><span>{shown.error}<DiagnosticAction message={shown.error} onSecrets={openSecrets} onPlugins={() => navigate('Plugins')} /></span></div>}
        <Source source={shown?.source} showRun={openSource} fail={setError} />
        <div className="work-stage">
          {runMissing ? <p className="empty-state">Run {runId} has been removed.</p> :
            runFailure ? <p className="notice problem" role="alert">{runFailure.kind === 'corrupt' ? `Run ${runId} is corrupt and cannot be opened. ${runFailure.message}` : runFailure.message}</p> :
            runId && !record && !fromEditor ? <p className="loading">Opening run…</p> :
            inspectedNode && !runId ? <Canvas key={'inspect:' + inspectedNode.name} workflow={inspectedNode.workflow} workflowName={inspectedNode.name} catalog={catalog} readOnlyMode="plugin" revision={revision} {...catalogActions} /> :
            <Canvas key={runId && (!fromEditor || runPath.length) ? runId + JSON.stringify(runPath) : opened.key} workflowName={runId ? '' : opened.name || ''} workflow={fromEditor && !runPath.length && !record?.step ? { ...viewed, view: workflow.view } : viewed} catalog={catalog}
              livePickRef={livePickRef} editorSelectionRef={editorSelectionRef}
              onEdit={runId ? undefined : setWorkflow} record={shown} runId={runId} runPath={runPath} stepRun={runId || stepRunHidden ? undefined : stepRun} onDismissStepRun={dismissStepRun} onOpenRun={openFullRun} openRunDisabled={startingRun} onRetryFollow={retryFollow}
              onStopLiveRun={stopLiveRun} stoppingLiveRun={stoppingLiveRun} onTriggerFromRun={openTriggerFromRun}
              onRunPart={runId ? undefined : runTo} runningPart={launchLocked} runPartTitle={liveActive ? runReason : undefined}
              revision={revision} drafts={runId ? undefined : drafts} onDraftChange={runId ? undefined : updateDraft} onManageSecrets={openSecrets} onOpenPlugins={() => navigate('Plugins')} onCatalogChanged={refreshCatalog}
              trail={[opened.name || 'New workflow']} onFrom={!runPath.length && record?.workflow && record.finished && !previewPending && !againPending ? from : undefined}
              onCall={record && (path => changeRunPath([...runPath, ...path]))}
              onUse={!runId ? path => setPendingSource(path) : !runPath.length && fromEditor && record?.finished ? useValue : undefined} pendingSource={!runId && pendingSource} onConnected={() => setPendingSource(null)}
              {...catalogActions} onSave={saveAs} onCheck={setChecked} flushRef={flushCheck} checkNow={!!runRequest || !!naming || pending.includes('save')} focusRequest={focusRequest} />}
          {shown && <details key={(shown.id || '') + ':' + emptyOutputs} className="report run-outputs" open={!emptyOutputs}>
            <summary>{emptyOutputs ? 'Run outputs · None declared (showing last step)' : 'Run outputs'}</summary>
            {emptyOutputs
              ? <p className="empty-outputs">No workflow outputs declared. Showing the last finished step above — use Give this back while editing to return outputs from this workflow.</p>
              : <Value runId={runId} scope={[runPath, 'outputs']} value={shown.outputs ?? undefined} port={{ fields: workflowDescription(report)?.outputs }} />}
          </details>}
          {!runId && enterInputs && <form id="run-inputs" key={runPromptKey} className="run-panel" noValidate onKeyDown={inputKeyDown} onSubmit={event => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            if (latest.current.startingRun || (!standaloneNode && latest.current.liveActive)) return;
            if (standaloneNode) {
              blurEditor();
              if (!reportInvalid(document.querySelector('#run-inputs :invalid'))) return;
              startStandalone(standaloneNode, inputValues(standaloneNode, latest.current.standaloneInputs), ++runSeq.current);
            } else if (partTarget) {
              if (validPart(partTarget, true)) {
                navSeq.current++;
                setRunRequest({ choice: 'part-start', step: partTarget, seq: ++runSeq.current, document: content(latest.current.workflow) });
              }
            } else requestRun('start');
          }}>
            <header className="run-panel-head">
              <h2>{standaloneNode ? 'Run ' + standaloneNode.name : partTarget ? 'Run to ' + partTarget : 'Run inputs'}</h2>
            </header>
            <div className="run-panel-body">
              {messages.filter(message => !message.input).map((message, i) => <p className="problem" tabIndex={-1} key={i}>{message.message}<DiagnosticAction message={message.message} onSecrets={openSecrets} onPlugins={() => navigate('Plugins')} /></p>)}
              {grouped ? inputCards.map(card => <section className="run-group" key={card.nodeId}>
                <h3 className="run-group-title">{card.title}</h3>{runFields(card.ports)}
              </section>) : runFields(inputCards[0]?.ports || shownInputNames)}
            </div>
            <div className="row run-panel-actions">
              <button ref={runButton} type="submit" className="primary" disabled={standaloneNode ? startingRun : partTarget ? launchLocked : runDisabled} title={tip('run', (standaloneNode || (partTarget && !liveActive) ? '' : runReason) || (partTarget ? 'Run to ' + partTarget : 'Start run'))}><Icon name="run" />{startingRun ? 'Starting…' : partTarget ? 'Run to ' + partTarget : 'Start run'}</button>
              <button type="button" disabled={startingRun} title={tip('close', 'Cancel')} onClick={() => cancelInputs()}>Cancel</button>
            </div>
          </form>}
        </div>
      </section>
    </div> : screen === 'Runs' ? <Runs runsRevision={runsRevision} showRun={(id, origin) => {
      if (latest.current.screen === 'Runs' && visit === navSeq.current) showRun(id, null, origin || { kind: 'runs' });
    }} fail={setError}
      perform={perform} pending={pending} ask={ask} filters={runFilters} onFiltersChange={setRunFilters} /> : screen === 'When' ?
      <When mutations={triggerMutations} runsRevision={runsRevision} catalog={catalog} showSecrets={openSecrets} onSave={saveAs} perform={perform} pending={pending} ask={ask} fail={setError}
        draft={whenDraft} setDraft={setWhenDraft} editing={whenEditing} setEditing={setWhenEditing} composerOpen={whenComposerOpen} setComposerOpen={setWhenComposerOpen}
        drafts={whenFieldDrafts} onDraftChange={(id, entry) => setWhenFieldDrafts(previous => changeDraft(previous, id, entry))}
        clearDrafts={step => setWhenFieldDrafts(previous => step ? Object.fromEntries(Object.entries(previous).filter(([, entry]) => entry.rootStep !== step)) : {})}
        onFinished={finishedTrigger}
        preset={whenPreset} onPresetApplied={() => setWhenPreset(null)} showRun={id => showRun(id, null, { kind: 'when' })}
        showRuns={name => { setRunFilters({ node: '', state: '', trigger: name }); setScreen('Runs'); }} revision={revision} /> : screen === 'Secrets' ?
      <Secrets presetName={secretPreset?.name} presetId={secretPreset?.id} perform={perform} pending={pending} ask={ask} fail={setError} revision={revision} /> :
      <Plugins sources={help.sources} catalog={catalog} onCatalogChanged={refreshCatalog} revision={revision} perform={perform} pending={pending} ask={ask} canConfirm={canConfirm} fail={setError} log={installLog} setLog={setInstallLog} draft={pluginDraft} setDraft={setPluginDraft} showSecrets={openSecrets} />}
    {guide && <Guide text={help.tutorial} onClose={() => setGuide(false)} />}</div>
    {pluginDraft && screen !== 'Plugins' && screen !== 'Secrets' && <PluginInspection draft={pluginDraft} setDraft={setPluginDraft} change={installPlugin} pending={pending} showSecrets={openSecrets} revision={revision} />}
    {preview && <Dialog className="box-editor" label="Run from here preview" onClose={dismissPreview}>
        <div className="toolbar"><strong>Run from here</strong><button disabled={previewPending || preview.missingSource || pending.includes('save') || !record || preview.source?.run !== record.id} onClick={() => from(preview.source.step, true)}>Start run</button><button title={tip('close', 'Back')} disabled={previewPending} onClick={dismissPreview}>Back</button></div>
        {preview.repeatAll && <div className="notice disk-change" role="status">
          <span>Running from “{preview.source.step}” repeats every call in that step, including any effects on external systems.</span>
        </div>}
        {previewUnsaved && <div className="notice disk-change" role="status">
          <span>Runs the saved workflow “{opened.name}”. Unsaved edits are not included.</span>
          <button type="button" disabled={pending.includes('save') || previewPending} onClick={saveAndRefreshPreview}>Save first</button>
        </div>}
        <Source source={preview.source} removed={preview.missingSource} onMissing={missingPreviewSource} disabled={previewPending} showRun={id => { if (!previewLocked()) openSource(id); }} fail={setError} />
        {error && <p className="notice problem">{error}</p>}
        <Canvas workflow={preview.workflow} catalog={catalog} record={preview} />
    </Dialog>}
    {keys && <Dialog className="run-inputs shortcuts" label="Shortcuts" closedby="any" onClose={() => setKeys(false)}>
      <Shortcuts />
    </Dialog>}
    {naming && <Dialog className="run-inputs" label="Save workflow" onClose={() => { if (!pending.includes('save')) setNaming(null); }}><form onSubmit={saveNamed}>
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
