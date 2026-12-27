import { useCallback, useEffect, useRef, useState } from 'react';
import { owner, useReply, useShortcuts } from './Canvas';
import { call, op } from './client';
import { cleanupRunIds, filterRuns, groupRunsByDate, groupRunsByWorkflow, isCorruptRun, isFailedRun, isPendingTriggerRun, isTerminalRun, runCounts, shortRunTime } from './model';
import { Duration } from './Value';

const emptyFilters = { node: '', state: '', trigger: '' };
const scopes = [['unsaved', 'Unsaved & partial'], ['older7d', 'Older than 7 days'], ['filtered', 'Current filter']];

export function Runs({ showRun, fail, perform, pending = [], ask, filters, onFiltersChange }) {
  const [runs, setRuns] = useState([]);
  const [localFilters, setLocalFilters] = useState(emptyFilters);
  const [groupBy, setGroupBy] = useState('date');
  const [menu, setMenu] = useState(false);
  const cleanup = useRef(null), opener = useRef(null), workflow = useRef(null), all = useRef(null);
  const openSeq = useRef(0);
  const openRun = id => { openSeq.current++; showRun(id); };
  useEffect(() => () => { openSeq.current++; }, []);
  const [version, setVersion] = useState(0), seq = useRef(0);
  const refresh = () => setVersion(++seq.current);
  const receive = useCallback(rows => { if (version === seq.current) setRuns(rows); }, [version]);
  useReply(op.runs, [], receive, fail, 1000);
  useEffect(() => {
    if (!menu) return;
    const outside = event => { if (!cleanup.current?.contains(event.target)) setMenu(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [menu]);

  const { node, state, trigger } = filters || localFilters;
  const change = onFiltersChange || setLocalFilters;
  const filter = patch => change({ node, state, trigger, ...patch });
  const filtered = !!(node || state || trigger);
  const runsById = new Map(runs.map(run => [run.id, run]));
  const baseRows = filterRuns(runs, node, '', trigger), counts = runCounts(baseRows);
  const rows = state ? filterRuns(baseRows, '', state) : baseRows;
  const groups = groupBy === 'date' ? groupRunsByDate(rows) : groupRunsByWorkflow(rows);
  const workflowNames = [...new Set([node, ...runs.map(run => run.node)])].filter(Boolean).sort();
  const triggers = [...new Set(runs.map(run => run.trigger))].filter(Boolean).sort();
  const removing = pending.includes('runs remove');
  useShortcuts({
    find: () => (workflow.current || all.current)?.focus(),
    close: () => {
      if (menu) { setMenu(false); opener.current?.focus(); }
      else if (filtered) change(emptyFilters);
      else return false;
    },
  }, event => !event.isComposing && !owner());

  const remove = (ids, scope) => {
    setMenu(false);
    if (menu) opener.current?.focus();
    const count = ids.length + (ids.length === 1 ? ' finished run' : ' finished runs');
    ask('Remove ' + count + '?', scope + '. This permanently removes ' + count + '. Stored files are kept.',
      menu ? 'Remove runs' : 'Remove run', () => perform(async () => {
        for await (const _ of call(op['runs remove'], ids)) {}
        const removed = new Set(ids);
        setRuns(previous => previous.filter(run => !removed.has(run.id)));
        refresh();
      }, 'runs remove'));
  };
  const origin = run => {
    if (isCorruptRun(run)) return null;
    if (!run.source) return run.trigger ? '⚡ ' + run.trigger : 'Manual';
    const { run: id, step } = run.source;
    const source = runsById.get(id);
    if (!source || isCorruptRun(source)) {
      return <span className="removed-tag" title={(source ? 'Corrupt' : 'Removed') + ' source run ' + id}>From {step} ({source ? 'corrupt' : 'removed'})</span>;
    }
    return <button type="button" className="quiet" title={'Source run ' + id + ' / ' + step} onClick={event => {
      event.stopPropagation(); openRun(id);
    }}>From {step}</button>;
  };
  const runRow = run => {
    const corrupt = isCorruptRun(run);
    const timestamp = run.created || run.started;
    const fullTime = timestamp ? new Date(timestamp).toLocaleString() : '';
    const name = corrupt ? 'Corrupt run record' : run.node || 'Unsaved workflow', title = run.step ? name + ' · ' + run.step : name;
    const busy = pending.includes('run:' + run.id);
    const active = run.state === 'running' || run.state === 'waiting';
    const act = operation => perform(async () => {
      const request = operation === op['runs again'] ? ++openSeq.current : null;
      for await (const id of call(operation, run.id)) if (request === openSeq.current) openRun(id);
      if (operation === op['runs stop']) refresh();
    }, 'run:' + run.id);
    return <li key={run.id} className={'run-row' + (active ? ' is-active' : '')} aria-busy={busy}
      style={corrupt ? { cursor: 'default' } : undefined} onClick={corrupt ? undefined : () => openRun(run.id)}>
      <span className={'state ' + run.state}>{run.state}</span>
      <div className="run-title">
        {corrupt ? <strong>{title} · {run.id}</strong> : <button type="button" className="quiet"><strong>{title}</strong></button>}
        {run.step && <span className="row-chip">To step</span>}
        {run.unsaved && <span className="row-chip">Unsaved</span>}
      </div>
      <span className="run-origin">{origin(run)}</span>
      <Duration record={run} />
      <time title={fullTime + ' · ' + run.id}>{shortRunTime(timestamp)}</time>
      <div className="row-actions" onClick={event => event.stopPropagation()}>
        {active ?
          <button type="button" className="quiet" disabled={busy} onClick={() => act(op['runs stop'])}>{isPendingTriggerRun(run) ? 'Cancel waiting event' : 'Stop'}</button>
          : isTerminalRun(run) && <>
            {!corrupt && <button type="button" className="quiet" disabled={busy || removing} title="Run again" aria-label="Run again" onClick={() => act(op['runs again'])}>↻</button>}
            <button type="button" className="quiet danger-text" disabled={busy || removing} title="Remove run" aria-label={'Remove run ' + run.id}
              onClick={() => remove([run.id], title + ' · ' + run.id)}>×</button>
          </>}
      </div>
      {run.error && isFailedRun(run) && <p className="run-error-line" title={run.error}>{run.error}</p>}
    </li>;
  };

  return <section className="runs">
    <header className="page-head">
      <div><h1>Runs</h1><p className="page-subtitle">See what each run received and returned.</p></div>
      {runs.some(isTerminalRun) && <div className="cleanup-wrap" ref={cleanup}>
        <button type="button" className="primary" ref={opener} aria-expanded={menu} disabled={removing} onClick={() => setMenu(!menu)}>Clean up…</button>
        {menu && <div className="cleanup-menu" role="group" aria-label="Clean up runs">
          {scopes.map(([scope, label]) => {
            const ids = cleanupRunIds(runs, scope, rows);
            return <button type="button" key={scope} disabled={!ids.length} onClick={() => remove(ids, label)}>{label} ({ids.length})</button>;
          })}
        </div>}
      </div>}
    </header>
    <div className="runs-bar">
      <div className="state-pills" role="group" aria-label="Filter by state">
        {['All', 'Active', 'Failed', 'Done'].map(label => {
          const key = label.toLowerCase(), value = key === 'all' ? '' : key;
          return <button type="button" key={key} ref={!value ? all : undefined} aria-pressed={state === value} onClick={() => filter({ state: value })}>
            {key === 'active' && counts.active > 0 && <span className="live-dot" aria-hidden="true" />}{label} {counts[key]}
          </button>;
        })}
      </div>
      {(workflowNames.length > 1 || !!node) && <select ref={workflow} aria-label="Filter by workflow" value={node} onChange={event => filter({ node: event.target.value })}>
        <option value="">All workflows and nodes</option>{workflowNames.map(name => <option key={name}>{name}</option>)}
      </select>}
      {trigger ? <button type="button" className="filter-chip" onClick={() => filter({ trigger: '' })}>Trigger: {trigger} ×</button>
        : triggers.length > 0 && <select aria-label="Filter by trigger" value="" onChange={event => filter({ trigger: event.target.value })}>
          <option value="">All triggers and manual runs</option>{triggers.map(name => <option key={name}>{name}</option>)}
        </select>}
      {filtered && <button type="button" className="quiet" onClick={() => change(emptyFilters)}>Clear filters</button>}
      <div className="group-toggle" role="group" aria-label="Group runs by">
        {['Date', 'Workflow'].map(label => <button type="button" key={label} aria-pressed={groupBy === label.toLowerCase()}
          onClick={() => setGroupBy(label.toLowerCase())}>{label}</button>)}
      </div>
    </div>
    {!rows.length && <div className="empty-state">{filtered ? <>No runs match these filters. <button type="button" onClick={() => change(emptyFilters)}>Clear filters</button></>
      : 'Run a workflow on Canvas to see what each step received and returned.'}</div>}
    {groups.map(group => <details className="list-group" open={!group.collapsed} key={groupBy + ':' + group.key}>
      <summary className="group-heading"><span>{group.label}</span><span className="group-count">{group.runs.length}</span>
        {group.latestState && <span className={'state ' + group.latestState}>{group.latestState}</span>}
      </summary>
      <ul className="list-card item-list">{group.runs.map(runRow)}</ul>
    </details>)}
  </section>;
}
