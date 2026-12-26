import { useState } from 'react';
import { useReply } from './Canvas';
import { op } from './client';
import { filterRuns } from './model';
import { Duration } from './Value';

export function Runs({ showRun, fail, filters = { node: '', state: '', trigger: '' }, onFiltersChange }) {
  const [runs, setRuns] = useState([]);
  const { node, state, trigger } = filters;
  const change = key => event => onFiltersChange({ ...filters, [key]: event.target.value });
  useReply(op.runs, [], setRuns, fail, 1000);
  const rows = filterRuns(runs, node, state, trigger);
  return <section className="runs"><h1>Runs</h1>
    {!runs.length && <p>Run a workflow on Canvas to see what each step received and returned.</p>}
    <div className="run-filters row"><label>Workflow<select aria-label="Filter by workflow" value={node} onChange={change('node')}>
      <option value="">All workflows and nodes</option>{[...new Set([node, ...runs.map(run => run.node)])].filter(Boolean).sort().map(name => <option key={name}>{name}</option>)}
    </select></label><label>State<select aria-label="Filter by state" value={state} onChange={change('state')}>
      <option value="">All states</option>{[...new Set([state, ...runs.map(run => run.state)])].filter(Boolean).sort().map(name => <option key={name}>{name}</option>)}
    </select></label><label>Trigger<select aria-label="Filter by trigger" value={trigger} onChange={change('trigger')}>
      <option value="">All triggers and manual runs</option>{[...new Set([trigger, ...runs.map(run => run.trigger)])].filter(Boolean).sort().map(name => <option key={name}>{name}</option>)}
    </select></label></div>
    {!rows.length ? runs.length > 0 && <p>No runs match these filters.</p> : <div className="table-scroll"><table>
      <thead><tr><th>Node</th><th>State</th><th>Created</th><th>Duration</th><th>Started by</th><th>Run</th></tr></thead>
      <tbody>{rows.map(run => <tr key={run.id}>
        <td><button className="quiet" onClick={() => showRun(run.id)}>{run.step ? run.node + ' · ' + run.step : run.node}</button>{run.unsaved && <small>Unsaved</small>}</td>
        <td><span className={'state ' + run.state}>{run.state}</span></td><td>{new Date(run.created || run.started).toLocaleString()}</td><td><Duration record={run} /></td>
        <td>{run.source ? <button className="quiet" onClick={() => showRun(run.source.run)}>{run.source.run} / {run.source.step}</button> : run.trigger || 'Manual'}</td>
        <td><button className="quiet" onClick={() => showRun(run.id)}>{run.id}</button></td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}
