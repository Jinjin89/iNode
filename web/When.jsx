import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Field, Messages, useCheckDelay, useProposal } from './Canvas';
import { owner, useReply, useShortcuts } from './ui';
import { call, op } from './client';
import { brief, content, emptyReport, escapeStepLiterals, groupTriggers, inputs, nodeName, problems, set, shortRunTime } from './model';
import { Duration } from './Value';

export function triggerDraft(node = '', values = {}) {
  return { inputs: {}, steps: { event: { use: '', in: {} }, run: { use: node, in: values, after: ['event'] } }, outputs: {} };
}

export const hasTriggerDraft = (draft, drafts = {}) => !!draft.doc?.trim() || Object.keys(drafts).length > 0
  || Object.values(draft.steps).some(step => step.use || Object.keys(step.in || {}).length);

// App owns this state so removal can finish while When is closed or has remounted.
export function useTriggerMutations() {
  const [version, setVersion] = useState(0);
  const generation = useRef(0), removedAt = useRef(new Map());
  const refresh = removed => {
    const next = ++generation.current;
    if (removed !== undefined) removedAt.current.set(removed, next);
    setVersion(next);
  };
  return { version, removedAt: removedAt.current, refresh };
}

let editSession = 0;

export function When({ catalog, mutations, onSave, perform, pending = [], ask, fail, showRun, showRuns, showSecrets, revision = '', runsRevision, preset, onPresetApplied,
  draft: savedDraft, setDraft, editing: savedEditing, setEditing, drafts, onDraftChange, clearDrafts, onFinished, composerOpen, setComposerOpen }) {
  const [list, setList] = useState({ rows: [], version: -1 });
  const localMutations = useTriggerMutations();
  const { version, removedAt, refresh } = mutations ?? localMutations;
  const rows = removedAt.size ? list.rows.filter(row => !removedAt.has(row.name)) : list.rows;
  const [localDraft, setLocalDraft] = useState(triggerDraft);
  const [localEditing, setLocalEditing] = useState(null);
  const editing = savedEditing === undefined ? localEditing : savedEditing, setTarget = setEditing || setLocalEditing;
  const liveRow = editing && rows.find(row => row.name === editing.name);
  const [localOpen, setLocalOpen] = useState(null);
  const draft = savedDraft ?? localDraft, edit = setDraft || setLocalDraft;
  const open = composerOpen === undefined ? localOpen : composerOpen, setOpen = setComposerOpen || setLocalOpen;
  const [formKey, setFormKey] = useState(0);
  const latestSession = useRef(null);
  latestSession.current = editing?.session;
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const lastPreset = useRef(null), triggerKindRef = useRef(null), opener = useRef(null);
  const [checked, setChecked] = useState({ document: '', revision: '', report: emptyReport });
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [notice, propose, , cancel] = useProposal(draft, edit, '(inline)', revision, drafts, undefined, setChecked);
  const [submitted, submit] = useState(null);
  const hasInvalidDrafts = Object.values(drafts || {}).some(entry => entry?.error || entry?.detached);
  const saving = pending.includes('trigger save'), adding = pending.includes('trigger add');
  const busy = adding || saving;
  const removing = !!editing && pending.includes('trigger remove:' + editing.name);
  const workingOn = name => pending.includes('trigger:' + name) || pending.includes('trigger remove:' + name);
  const key = content(draft), report = checked.report;
  const dirty = editing ? key !== editing.original || Object.keys(drafts || {}).length > 0 : hasTriggerDraft(draft, drafts);
  const close = (discard = !!editing) => {
    if (discard) {
      setTarget(null);
      clearDrafts?.();
      edit(triggerDraft());
    }
    cancel();
    submit(null);
    setOpen(false);
    opener.current?.focus();
  };
  const cancelForm = () => {
    if (editing && dirty) ask('Discard trigger changes?', 'Your edits to “' + editing.name + '” will be lost.', 'Discard changes', close);
    else close();
  };
  const load = (next, row) => {
    setTarget(row ? { name: row.name, version: row.version, original: content(next), session: ++editSession } : null);
    cancel();
    submit(null);
    clearDrafts?.();
    latestDraft.current = next;
    edit(next);
    setOpen(true);
    setFormKey(key => key + 1);
  };
  useShortcuts({ close: (event, typed) => {
    if (!open) return false;
    if (typed) { event.target.blur(); return; }
    cancelForm();
  } }, event => !event.isComposing && !owner());
  useEffect(() => {
    if (open) triggerKindRef.current?.focus();
  }, [open, formKey]);
  useEffect(() => {
    if (!preset?.id || lastPreset.current === preset.id) return;
    lastPreset.current = preset.id;
    const nodeInputs = catalog.find(node => node.name === preset.node)?.inputs;
    load(triggerDraft(preset.node, escapeStepLiterals(preset.inputs, nodeInputs)));
    onPresetApplied?.();
  }, [preset, onPresetApplied, catalog]);
  const chooseRow = (row, update = false) => {
    if (removedAt.has(row.name) || workingOn(row.name) || update && (row.state !== 'off' || !row.version)) return;
    const choose = () => load(structuredClone(row.workflow), update && row);
    if (!dirty) return choose();
    ask('Replace trigger draft?', (update ? 'Editing' : 'Duplicating') + ' “' + row.name + '” replaces your current draft.',
      update ? 'Edit' : 'Duplicate', choose);
  };
  const matches = checked.document === key && checked.revision === revision;
  const fresh = matches && checked.failedAttempt === undefined;
  const failed = matches && checked.failedAttempt === checkAttempt;
  const receive = useCallback(report => setChecked({ document: key, revision, report }), [key, revision]);
  const checkFailed = useCallback((message, error) => {
    if (message || error) {
      submit(null);
      setChecked({ document: key, revision, report: emptyReport, failedAttempt: checkAttempt });
    }
    fail(message);
  }, [key, revision, checkAttempt, fail]);
  const [waiting, flushCheck] = useCheckDelay(key, revision, !open || fresh || !!submitted);
  const needsCheck = open && !fresh && !failed && !waiting;
  useReply(needsCheck && op.check, [draft], receive, checkFailed);
  const receiveRows = useCallback(rows => {
    // Only a read started after deletion can show a newly created trigger of the same name.
    for (const [name, removed] of removedAt) if (version >= removed) removedAt.delete(name);
    setList(previous => version < previous.version ? previous : { rows, version });
    const empty = !rows.some(row => !removedAt.has(row.name));
    setOpen(previous => previous ?? empty);
  }, [setOpen, revision, runsRevision, version, removedAt]);
  useReply(op['trigger list'], [], receiveRows, fail, true);
  const finish = (removed = false) => {
    if (onFinished) {
      if (onFinished(draft, removed)) { opener.current?.focus(); return true; }
    } else if (latestSession.current === editing?.session && (removed || draft === latestDraft.current)) {
      close(true);
      return true;
    }
    return false;
  };
  const change = (operation, name) => perform(async () => {
    for await (const _ of call(operation, name)) {}
    if (operation === op['trigger remove']) {
      refresh(name);
      if (editing?.name === name && latestSession.current === editing.session) finish(true);
    }
  }, (operation === op['trigger remove'] ? 'trigger remove:' : 'trigger:') + name);
  const save = () => perform(async () => {
    const args = editing ? [op['trigger save'], editing.name, editing.version, draft] : [op['trigger add'], draft];
    let saved;
    try {
      for await (saved of call(...args)) {}
    } catch (error) {
      if (error.kind === 'conflict') refresh();
      throw error;
    }
    refresh();
    if (!finish() && editing && saved?.version) {
      // The same editor can have newer input while its previous save is in flight.
      setTarget(current => current?.session === editing.session
        ? { ...current, version: saved.version, original: content(saved.workflow) } : current);
    }
  }, editing ? 'trigger save' : 'trigger add');
  const turnOff = liveRow?.state === 'on';
  useEffect(() => {
    if (!submitted) return;
    if (!open || busy || removing || turnOff || hasInvalidDrafts || submitted.key !== key) { submit(null); return; }
    if (!fresh) return;
    submit(null);
    if (!report.problems.length && submitted.form.checkValidity()) save();
  }, [submitted, key, checked, revision, open, hasInvalidDrafts, turnOff, busy, removing]);
  const event = catalog.find(node => node.name === draft.steps.event.use);
  const outputs = Object.keys(event?.outputs || {});
  const choosing = !draft.steps.event.use || !draft.steps.run.use;
  const label = editing ? 'Save trigger' : 'Add trigger';
  const reason = hasInvalidDrafts ? 'Finish or discard invalid draft edits before ' + (editing ? 'saving' : 'adding') + ' this trigger.'
    : turnOff ? 'Turn off to edit'
    : choosing ? 'Choose when and what to run' : fresh && report.problems.length ? 'Fix the marked inputs' : '';
  const runLink = run => {
    if (!run) return '—';
    const time = run.finished || run.started || run.created;
    return <button type="button" className="quiet run-link" title={run.id} onClick={() => showRun(run.id)}>
      <span className={'state ' + run.state}>{run.state}</span> <time title={time && new Date(time).toLocaleString()}>{shortRunTime(time)}</time>
    </button>;
  };
  const instruction = step => {
    const ports = inputs(step.use, step.in, catalog);
    const args = Object.entries(step.in || {}).map(([name, value]) => name + ': ' + brief(value, ports[name], true));
    return nodeName(step.use) + (args.length ? ' (' + args.join(', ') + ')' : '');
  };
  const waitingEvents = row => row?.waiting > 0 && <span className="waiting-pill">{row.waiting} waiting {row.waiting === 1 ? 'event' : 'events'}
    <button type="button" className="quiet" disabled={workingOn(row.name)}
      onClick={() => ask('Clear waiting events?', 'Delete all waiting events for trigger “' + row.name + '”? Its current run will continue.', 'Clear waiting', () => change(op['trigger clear'], row.name))}>Clear</button></span>;
  const triggerCard = row => {
    const working = workingOn(row.name);
    const { event, run } = row.workflow?.steps || {};
    const complete = event?.use && run?.use;
    const title = row.workflow?.doc?.trim() || (complete ? 'When ' + nodeName(event.use) + ' → Run ' + nodeName(run.use) : 'Invalid trigger');
    return <li key={row.name} className="trigger-card" aria-busy={working}>
      <header className="row">
        <label className="switch" aria-busy={working}>
          <input aria-label={'On ' + row.name} type="checkbox" checked={row.state === 'on'} disabled={working}
            onChange={event => change(event.target.checked ? op['trigger on'] : op['trigger off'], row.name)} />
        </label>
        <strong>{title}</strong><code className="trigger-id">{row.name}</code>
        {row.current && <button type="button" className="quiet run-link" title={row.current.id} onClick={() => showRun(row.current.id)}>
          <span className={'state ' + row.current.state}>{row.current.state} <Duration record={row.current} /></span>
        </button>}
        {waitingEvents(row)}
      </header>
      {complete && <p className="trigger-sentence">When {instruction(event)} → Run {instruction(run)}</p>}
      {row.error && <p className="problem">{row.error}</p>}
      <footer className="row">
        <span>Last: {runLink(row.last)}</span>
        {row.last_failure && <span>Last failure: {runLink(row.last_failure)}</span>}
        <button type="button" className="quiet" onClick={() => showRuns(row.name)}>View runs</button>
        <div className="row-actions">
          {complete && row.version && <button type="button" className="quiet" disabled={working || busy || row.state !== 'off'}
            title={row.state === 'on' ? 'Turn off to edit' : undefined} aria-label={row.state === 'on' ? 'Edit (turn off to edit)' : undefined}
            onClick={() => chooseRow(row, true)}>Edit</button>}
          {complete && <button type="button" className="quiet" disabled={working || busy} onClick={() => chooseRow(row)}>Duplicate</button>}
          <button type="button" className="quiet danger-text" disabled={working} onClick={() => ask('Remove trigger?', 'Remove trigger “' + row.name + '” and its waiting events? Its current run will continue.', 'Remove trigger', () => change(op['trigger remove'], row.name))}>Remove</button>
        </div>
      </footer>
    </li>;
  };
  return <section className="when">
    <header className="page-head">
      <div><h1>When</h1><p className="page-subtitle">Start workflows automatically when an event arrives.</p></div>
      <button type="button" className="primary" ref={opener} aria-expanded={!!open} onClick={open ? cancelForm : () => setOpen(true)}>{open ? 'Close' : '+ New trigger'}</button>
    </header>
    {!open && list.version === version && !rows.length && <div className="empty-state">No triggers yet. <button type="button" onClick={() => setOpen(true)}>+ New trigger</button></div>}
    {open && <form className="trigger-composer" aria-busy={removing} onBlur={event => { if (waiting && !event.currentTarget.contains(event.target)) flushCheck(); }}
      onInputCapture={() => { submit(null); cancel(); }} onSubmit={event => {
      event.preventDefault();
      if (removing || hasInvalidDrafts) return;
      flushSync(() => document.activeElement?.blur());
      if (failed) setCheckAttempt(attempt => attempt + 1);
      submit({ key: content(latestDraft.current), form: event.currentTarget });
    }}>
      {editing && <header className="row"><strong>Editing {editing.name}</strong>{waitingEvents(liveRow)}</header>}
      <label>Note<input className="trigger-note-input" aria-label="Trigger note" disabled={removing} placeholder="Optional note (e.g. Morning expense digest)…"
        value={draft.doc || ''} onBlur={() => flushCheck()} onChange={event => edit(set(draft, ['doc'], event.target.value || undefined))} /></label>
      {notice && <p className="notice problem" role="alert">{notice.message}</p>}
      <fieldset className="trigger-steps" key={formKey} disabled={removing} inert={removing || undefined}>
        {['event', 'run'].map(key => {
          const step = draft.steps[key];
          const node = catalog.find(node => node.name === step.use);
          const ports = { ...inputs(step.use, step.in, catalog), ...(fresh && report.nodes[JSON.stringify(['steps', key])]?.inputs) };
          return <section key={key}><h3>{key === 'event' ? '1. When' : '2. Run'}</h3>
            <select ref={key === 'event' ? triggerKindRef : undefined} aria-label={key === 'event' ? 'Trigger kind' : 'Node to run'} value={nodeName(step.use)}
              onChange={event => {
                clearDrafts?.(key);
                edit(set(draft, ['steps', key], { ...step, use: event.target.value, in: {} }));
              }}>
              <option value="">Choose a {key === 'event' ? 'trigger kind' : 'node'}</option>
              {step.use && !node && <option disabled>{nodeName(step.use)}</option>}
              {catalog.filter(node => key !== 'event' || node.trigger).map(node => <option key={node.name} disabled={!!node.problem} title={node.problem}>{node.name}</option>)}
            </select>{step.use && <><p>{node?.doc}</p>
            <Messages items={fresh ? problems(report, '(inline)/' + key, 'use') : []} />
            {Object.entries(ports).map(([name, port]) => {
              const path = ['steps', key, 'in', name];
              return <div className="port" key={step.use + ':' + name}>
                <Field label={name} port={port} value={step.in?.[name]} catalog={catalog} path={path} onSave={onSave} onManageSecrets={showSecrets}
                  revision={revision} propose={propose} drafts={drafts} onDraftChange={onDraftChange} onChange={next => edit(current => set(current, path, next))}>
                  {key === 'run' && outputs.length > 0 && <select className="event-data-select quiet" aria-label={'Use event data for ' + name} value=""
                    onChange={event => {
                      const value = '=event.' + event.target.value;
                      propose(current => ({ workflow: set(current, path, value), path }));
                    }}>
                    <option value="" disabled>Use event data ▾</option>{outputs.map(name => <option key={name}>{name}</option>)}
                  </select>}
                </Field>
                <Messages items={fresh ? problems(report, '(inline)/' + key, name) : []} />
              </div>;
            })}</>}
          </section>;
        })}
      </fieldset>
      <footer className="row">
        {hasInvalidDrafts ? <p className="notice problem" role="alert">{reason} <button type="button" className="quiet" disabled={removing} onClick={() => {
          submit(null); cancel(); clearDrafts();
        }}>Discard draft edits</button></p> : reason && <p>{reason}</p>}
        <button type="button" className="quiet" onClick={cancelForm}>Cancel</button>
        <button className="primary" disabled={removing || busy || !!reason || notice?.checking} title={reason || label} type="submit">{saving ? 'Saving…' : adding ? 'Adding…' : label}</button>
      </footer>
    </form>}
    {groupTriggers(rows).map(group => <details className="list-group" key={group.key} open>
      <summary className="group-heading"><span>{group.label}</span><span className="group-count">{group.rows.length}</span></summary>
      <ul className="list-card item-list">{group.rows.map(triggerCard)}</ul>
    </details>)}
  </section>;
}
