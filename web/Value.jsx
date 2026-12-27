import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import { box, brief, canReference, copyText, duration, fileLabel, fileValue, kind, tableColumns, textPreview, type } from './model';

export function Duration({ record }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!record.started || record.finished) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [record.started, record.finished]);
  return <time className="duration">{duration(record, now)}</time>;
}

const compound = value => value !== null && typeof value === 'object' && !fileValue(value);

// Remember only display choices, never the run's values. Inspectors can unmount
// and remount as the user moves between a live result and its recorded run.
const expansions = new Map();
function useExpansion(runId, scope, path, field, initial = false) {
  const [local, setLocal] = useState(initial);
  if (!runId) return [local, setLocal];
  const key = JSON.stringify([scope, path, field]);
  const current = expansions.get(runId)?.get(key) ?? initial;
  return [current, next => {
    if (next === current) return;
    const choices = expansions.get(runId) || new Map();
    choices.set(key, next);
    expansions.delete(runId);
    expansions.set(runId, choices);
    if (expansions.size > 8) expansions.delete(expansions.keys().next().value);
    setLocal(previous => !previous);
  }];
}

function Scalar({ value, runId, scope, path }) {
  const [all, showAll] = useExpansion(runId, scope, path, 'text');
  useEffect(() => { if (!runId) showAll(false); }, [value, runId]);
  if (value === undefined) return <span className="val-muted">Not available</span>;
  if (value === null) return <span className="val-chip val-null">null</span>;
  if (typeof value === 'boolean') return <span className={'val-chip val-bool ' + (value ? 'is-true' : 'is-false')}>{String(value)}</span>;
  if (typeof value === 'number') return <span className="val-num">{String(value)}</span>;
  if (fileValue(value)) return <span className="val-file">{fileLabel(value)}</span>;
  if (typeof value === 'object') return <span className="val-muted">{Array.isArray(value) ? '[]' : '{}'}</span>;
  if (value === '') return <span className="val-muted">""</span>;
  const preview = textPreview(value);
  return <span className="value-text">{all ? value : preview}
    {!all && preview !== value && <button type="button" className="quiet show-all" onClick={() => showAll(true)}>Show all</button>}
  </span>;
}

function NestedValue({ label, value, port, path, onUse, level, actions, runId, scope }) {
  const [open, setOpen] = useExpansion(runId, scope, path, 'open', level === 0);
  return <details className="value-kv-nested" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span className="value-key">{label}</span><span className="value-brief">{brief(value, port)}</span>{actions}</summary>
    {open && <Value runId={runId} scope={scope} value={value} port={port} path={path} onUse={onUse} level={level + 1} />}
  </details>;
}

export function Value({ runId, scope, value, port = {}, path = [], onUse, level = 0, compact = false, references = false }) {
  const [rawJson, setRawJson] = useExpansion(runId, scope, path, 'json');
  const [all, showAll] = useExpansion(runId, scope, path, 'all');
  const [copied, setCopied] = useState(null);
  const copySeq = useRef(0), valueRef = useRef(value);
  if (!Object.is(valueRef.current, value)) {
    valueRef.current = value;
    copySeq.current++;
  }
  useEffect(() => { setCopied(null); if (!runId) showAll(false); }, [value, runId]);
  if (compact) {
    const text = brief(value, port, references);
    const full = fileValue(value) ? fileLabel(value) : copyText(value) || text;
    return <span className="value-preview" title={full}>{text}</span>;
  }
  const tagged = kind(port) && !['any', 'text', 'number', 'bool', 'object', 'list'].includes(kind(port));
  const actions = (item, at) => item !== undefined && <span className="field-actions">
    <button type="button" title="Copy value" onClick={async event => {
      event.preventDefault(); event.stopPropagation();
      const seq = ++copySeq.current;
      let message = 'Copied';
      try { await navigator.clipboard.writeText(copyText(item)); }
      catch (error) { message = error.message; }
      if (copySeq.current === seq && Object.is(valueRef.current, value)) setCopied({ at, message, seq });
    }}><Icon name="copy" />{copied?.seq === copySeq.current && copied.at.length === at.length && at.every((part, i) => part === copied.at[i]) ? copied.message : 'Copy'}</button>
    {onUse && canReference(at) && <button type="button" title={'Use =' + at.join('.')} onClick={event => {
      event.preventDefault(); event.stopPropagation(); onUse(at);
    }}>Use this</button>}
  </span>;
  const tree = compound(value), list = Array.isArray(value);
  const keys = tree && !list ? Object.keys(value) : [];
  const count = list ? value.length : keys.length;
  const limit = all ? count : Math.min(count, 8);
  const cols = list && !rawJson ? tableColumns(value) : null;
  return <div className={'returned-value nodrag nopan' + (box(port) ? ' box' : '')} onClick={event => event.stopPropagation()}>
    {tagged && <small className="value-type">{box(port) ? 'Box · ' : ''}{type(port)}</small>}
    {!tree || !count ? <div className="value-scalar"><Scalar runId={runId} scope={scope} path={path} value={value} />{actions(value, path)}</div> : <>
      {level === 0 && <div className="value-head">
        {list && <span>{count} {count === 1 ? 'item' : 'items'}</span>}
        <button type="button" className="quiet value-mode" onClick={() => setRawJson(!rawJson)}>{rawJson ? 'Structured' : 'JSON'}</button>
        {actions(value, path)}
      </div>}
      {rawJson ? <pre className="value-json">{JSON.stringify(value, null, 2)}</pre>
        : cols ? <div className="value-table-wrap"><table className="value-table">
          <thead><tr><th className="val-idx">#</th>{cols.map(col => <th key={col}>{col}</th>)}</tr></thead>
          <tbody>{value.slice(0, limit).map((row, i) => <tr key={i}>
            <td className="val-idx" tabIndex={0}>{i}{actions(row, [...path, i])}</td>
            {cols.map(col => !Object.hasOwn(row, col) || row[col] === undefined ? <td className="val-missing" key={col}>—</td>
              : <td key={col} tabIndex={0} className={typeof row[col] === 'number' ? 'is-num' : undefined}>
                <span className="val-cell"><Scalar runId={runId} scope={scope} path={[...path, i, col]} value={row[col]} /></span>{actions(row[col], [...path, i, col])}
              </td>)}
          </tr>)}</tbody>
        </table></div>
        : <div className="value-kv">{Array.from({ length: limit }, (_, i) => {
          const key = list ? i : keys[i], child = value[key], at = [...path, key];
          const childPort = list ? port?.item : port?.fields?.[key];
          return compound(child) && (Array.isArray(child) ? child.length : Object.keys(child).length)
            ? <NestedValue runId={runId} scope={scope} key={key} label={key} value={child} port={childPort} path={at} onUse={onUse} level={level} actions={actions(child, at)} />
            : <div className="value-kv-row" key={key}><span className="value-key">{key}</span>
              <div className="value-scalar"><Scalar runId={runId} scope={scope} path={at} value={child} />{actions(child, at)}</div>
            </div>;
        })}</div>}
      {!rawJson && count > limit && <button type="button" className="quiet show-all" onClick={() => showAll(true)}>Show all {count}</button>}
    </>}
  </div>;
}
