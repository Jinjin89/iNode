export type Values = Record<string, any>;
export type Port = string | { type: string; kind?: string; item?: Port; fields?: Record<string, Port>; default?: any; optional?: boolean };
export type Definition = string | Workflow;
export type Step = { doc?: string; use: Definition; in?: Values; after?: string[] };
type Boundary = 'inputs' | 'outputs';
export type BoundaryCardSpec = { id: string; title?: string; ports: string[] };
export type BoundaryCard = { nodeId: string; cardId: string; kind: Boundary; title: string; ports: string[]; primary: boolean };
export type Workflow = { doc?: string; inputs?: Record<string, Port>; steps?: Record<string, Step>; outputs?: Values;
  view?: Values & { cards?: Partial<Record<Boundary, BoundaryCardSpec[]>> } };
export type PluginEntry = { name: string; doc: string; source: string; origin: string; installed: boolean };
export type BoxSlotInfo = { caller_inputs?: string[]; fill_inputs?: string[]; accepts_zero?: boolean; needs_no_effect?: boolean };
export type FitCandidate = {
  name: string; doc: string; mode: 'box' | 'wire' | 'after'; status: 'ready' | 'needs_fill' | 'unchecked' | 'incompatible';
  port?: string; wrap_list?: boolean; caller_inputs?: string[]; fill_inputs?: string[]; reason?: string;
};
export type FitsResult = { kind: 'box' | 'value' | 'after' | 'output'; expected?: string; box?: BoxSlotInfo; candidates: FitCandidate[] };
export const INPUT_TYPE_PRESETS = ['text', 'number', 'bool', 'secret', 'file', 'list of text', 'list of number', 'list of object', 'object', 'any'] as const;
export type Description = { name?: string; doc?: string; trigger?: boolean; inputs?: Record<string, Port>; outputs?: Record<string, Port>; workflow?: Workflow; version?: string; problem?: string };
export type Source = { run: string; step: string; inputs: Record<string, string[]> };
export type Run = { id?: string; node: string; step?: string; unsaved?: boolean; trigger?: string; source?: Source; created?: string; started?: string; finished?: string; state: string; inputs: Values | null; outputs: Values | null; steps?: Record<string, Run>; workflow?: Workflow; error?: string };
export type RunGroup = { key: string; label: string; runs: Run[]; collapsed?: boolean; latestState?: string };
export type TriggerRow = { name: string; version?: string; workflow?: Workflow; state: string; current?: Run; waiting: number; last?: Run; last_failure?: Run; error?: string };
export type Problem = { step: string; input: string; message: string };
export type Reference = { step: string; input: string; from: string[]; path: Path; bad?: boolean; unchecked?: boolean };
export type Report = { problems: Problem[]; unchecked: Problem[]; references: Reference[]; nodes: Record<string, Description> };
export const emptyReport: Report = { problems: [], unchecked: [], references: [], nodes: {} };
export type Path = (string | number)[];
export type NavigationTarget = { nodeId: string; field?: Path };
export const content = (workflow: Workflow | null): string => JSON.stringify(workflow && { ...workflow, view: undefined });

export const type = (port?: Port): string => typeof port === 'string' ? port : port?.type || 'any';
export const kind = (port?: Port | null): string | undefined => port !== null && typeof port === 'object' ? port.kind : undefined;
export const emptyValue = (port?: Port | null): any => (port !== null && typeof port === 'object' ? port.default : undefined)
  ?? (({ text: '', number: 0, bool: false, list: [], object: {} } as Values)[kind(port) || ''] ?? null);
export const workflowDescription = (report: Report): Description | undefined => report.nodes[JSON.stringify(null)];
export const box = (port?: Port | null): boolean => kind(port) === 'node';
export const nodeName = (use: Definition): string => typeof use === 'string' ? use : 'Inline workflow';
export const reference = (value: any): boolean => typeof value === 'string' && value.startsWith('=') && !value.startsWith('==');
export const handle = (path: Path): string => encodeURIComponent(JSON.stringify(path));
export const parseHandle = (id: string): Path => JSON.parse(decodeURIComponent(id));
export const copyText = (value: any): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
export const commandText = (args: unknown[]): string => args.map(raw => {
  const word = String(raw);
  return !word || /[\p{White_Space}'"$`\\|&;<>*?\[\]{}()!~#]/u.test(word) ? "'" + word.replaceAll("'", "'\\''") + "'" : word;
}).join(' ');
export const fileValue = (value: any): boolean => value !== null && typeof value === 'object' && Object.hasOwn(value, '$file') && typeof value.$file === 'string';
export function fileLabel(value: any): string {
  if (!fileValue(value) || typeof value.name !== 'string' || !Number.isFinite(value.size) || value.size < 0) return copyText(value);
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let index = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, value.size)) / 3));
  const rounded = (index: number) => Math.round(value.size / (1000 ** index / 10)) / 10;
  if (rounded(index) >= 1000 && index < units.length - 1) index++;
  return value.name + ' · ' + rounded(index) + ' ' + units[index];
}
export function fileInput(text: string): any {
  if (text.trim().startsWith('{')) { try { return JSON.parse(text); } catch {} }
  return text;
}

const genericOutputs = new Set(['value', 'result', 'text', 'output', 'out']);
function sourceLabel([name, port, ...rest]: Path): string {
  if (port === undefined || (name !== 'inputs' && !rest.length && genericOutputs.has(String(port)))) return String(name ?? '');
  return [port, ...rest].join('.');
}

export function shortSource(from: Path, allSources: Path[] = []): string {
  const labels = new Map([from, ...allSources].map(path => [path.join('.'), sourceLabel(path)]));
  // A qualified label can itself be another source's short label.
  let changed = true;
  while (changed) {
    const seen = new Set<string>(), collisions = new Set<string>();
    for (const label of labels.values()) {
      if (seen.has(label)) collisions.add(label);
      seen.add(label);
    }
    changed = false;
    for (const [path, label] of labels) if (path !== label && collisions.has(label)) {
      labels.set(path, path);
      changed = true;
    }
  }
  return labels.get(from.join('.'))!;
}

const isObject = (value: any): value is Values => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validInlineWorkflow(value: any): value is Workflow {
  if (!isObject(value) || (value.doc !== undefined && typeof value.doc !== 'string')) return false;
  if (value.inputs !== undefined) {
    if (!isObject(value.inputs)) return false;
    for (const port of Object.values(value.inputs)) {
      if (typeof port === 'string') continue;
      if (!isObject(port) || (port.type !== undefined && typeof port.type !== 'string')) return false;
    }
  }
  if (value.outputs !== undefined && !isObject(value.outputs)) return false;
  return value.steps === undefined || (isObject(value.steps) && Object.values(value.steps).every(step =>
    isObject(step) && (step.doc === undefined || typeof step.doc === 'string')
    && (step.after === undefined || Array.isArray(step.after))
    && (step.in === undefined || isObject(step.in))
    && (typeof step.use === 'string' || validInlineWorkflow(step.use))));
}

export function valueAt(root: any, path: Path): any {
  for (const key of path) {
    if (!root || typeof root !== 'object' || !Object.hasOwn(root, key)) return;
    root = root[key];
  }
  return root;
}

export function activeReferences(workflow: Workflow, report: Report): Reference[] {
  return report.references.filter(ref => valueAt(workflow, ref.path) === '=' + ref.from.join('.'));
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const shortVal = (value: any, expressions: boolean): string => typeof value === 'string' && !(expressions && reference(value))
  ? JSON.stringify(oneLine(value)) : brief(value, undefined, expressions);
const pairLabel = ([key, value]: [string, any], expressions: boolean) => key + ': ' + shortVal(value, expressions);

function boxBrief(raw: any): string {
  if (!isObject(raw)) return 'Invalid box';
  if (typeof raw.doc === 'string' && raw.doc.trim()) return oneLine(raw.doc);
  const { use, in: values } = raw;
  if (typeof use === 'string') {
    if (!use.trim() || (values !== undefined && !isObject(values))) return 'Invalid box';
    const entries = Object.entries(values || {}).filter(([, value]) => value !== undefined);
    if (!entries.length) return use;
    if (entries.length === 1) return shortVal(entries[0][1], true) + ' · ' + use;
    return use + '(' + entries.slice(0, 2).map(entry => pairLabel(entry, true)).join(', ') + (entries.length > 2 ? ', …)' : ')');
  }
  if (!isObject(use)) return 'Invalid box';
  if (typeof use.doc === 'string' && use.doc.trim()) return oneLine(use.doc);
  const steps = isObject(use.steps) ? Object.values(use.steps) : [];
  const outputs = isObject(use.outputs) ? Object.entries(use.outputs) : [];
  if (!steps.length && outputs.length === 1) return '→ ' + shortVal(outputs[0][1], true);
  if (steps.length === 1) {
    const step = steps[0];
    if (!isObject(step) || !(typeof step.use === 'string' || isObject(step.use))) return 'Invalid box';
    const args = isObject(step.in) ? Object.values(step.in).filter(value => value !== undefined) : [];
    const labels = args.slice(0, 2).map(value => reference(value) ? value.replace(/^=(inputs\.)?/, '') : shortVal(value, true));
    return nodeName(step.use) + '(' + labels.join(', ') + (args.length > 2 ? ', …)' : ')');
  }
  return steps.length + ' steps → ' + (outputs.slice(0, 2).map(([key]) => key).join(', ') || 'output');
}

function listBrief(items: any[], itemPort: Port | undefined, expressions: boolean): string {
  const count = items.length + (items.length === 1 ? ' item' : ' items');
  if (!items.length) return count;
  const limit = box(itemPort) || (isObject(items[0]) && !fileValue(items[0])) ? 2 : 3;
  const sample = items.slice(0, limit).map(item => {
    if (fileValue(item)) return fileLabel(item);
    if (box(itemPort) || !isObject(item)) return brief(item, itemPort, expressions);
    const text = Object.values(item).find(v => typeof v === 'string' && (!expressions || !reference(v)) && v.trim());
    if (text !== undefined) return brief(text, undefined, expressions);
    const scalar = Object.entries(item).find(([, v]) => typeof v === 'number' || typeof v === 'boolean');
    return scalar ? pairLabel(scalar, expressions) : '{' + Object.keys(item).slice(0, 2).join(', ') + '}';
  });
  return count + ' · ' + sample.join(', ') + (sample.length < items.length ? '…' : '');
}

export function brief(value: any, port?: Port, expressions = false): string {
  if (value === undefined) return '';
  if (fileValue(value)) return fileLabel(value);
  if (typeof value === 'string') {
    const text = oneLine(value);
    if (!text) return '""';
    if (!box(port) && !/\s/.test(text) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)
      && (kind(port) === 'file' || text.length > 24) && text.includes('/')) {
      const first = text.indexOf('/'), last = text.lastIndexOf('/');
      if (last > first) return text.slice(0, first) + '/…' + text.slice(last);
      if (first > 8 && text.length > 24) return text.slice(0, 8) + '…' + text.slice(last);
    }
    return text;
  }
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return listBrief(value, typeof port === 'object' && port ? port.item : undefined, expressions);
  if (box(port) && Object.hasOwn(value, 'use')) return boxBrief(value);
  const entries = Object.entries(value);
  if (!entries.length) return '{}';
  const extra = (n: number) => entries.length > n ? ' +' + (entries.length - n) : '';
  if (expressions && entries.every(([, child]) => reference(child))) {
    const sources = entries.map(([, child]) => String(child).slice(1).split('.'));
    return sources.slice(0, 3).map(path => shortSource(path, sources)).join(', ') + extra(3);
  }
  return entries.slice(0, 2).map(entry => pairLabel(entry, expressions)).join(', ') + extra(2);
}

export const textPreview = (text: string): string => text.split('\n').slice(0, 8).join('\n').slice(0, 400);
export const canReference = (path: Path): boolean => path.length >= 2 && path.every(part => !String(part).includes('.'));

export function tableColumns(value: any): string[] | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const columns = new Set<string>();
  for (const row of value) {
    if (!isObject(row) || fileValue(row)) return null;
    for (const [key, cell] of Object.entries(row)) {
      columns.add(key);
      if (columns.size > 6) return null;
      if (cell === null || cell === undefined || typeof cell === 'number' || typeof cell === 'boolean' || fileValue(cell)) continue;
      if (typeof cell !== 'string' || cell.length > 120 || cell.includes('\n')) return null;
    }
  }
  return columns.size ? [...columns] : null;
}

const isActiveRun = (run: Run) => run.state === 'running' || run.state === 'waiting';
export const isCorruptRun = (run: Run): boolean => run.state === 'corrupt';
export const isFailedRun = (run: Run) => run.state === 'failed' || run.state === 'interrupted' || isCorruptRun(run);
export const isTerminalRun = (run: Run): boolean => run.state === 'done' || isFailedRun(run);
export const isPendingTriggerRun = (run: Run): boolean => !!run.trigger && run.state === 'waiting' && !run.started;

export function filterRuns(runs: Run[], node: string, state: string, trigger = ''): Run[] {
  return runs.filter(run => (!node || run.node === node) && (!trigger || run.trigger === trigger)
    && (!state || (state === 'active' ? isActiveRun(run) : state === 'failed' ? isFailedRun(run) : run.state === state)));
}

export function runCounts(runs: Run[]) {
  const counts = { all: runs.length, active: 0, failed: 0, done: 0 };
  for (const run of runs) {
    if (isActiveRun(run)) counts.active++;
    else if (isFailedRun(run)) counts.failed++;
    else if (run.state === 'done') counts.done++;
  }
  return counts;
}

const runTime = (run: Run) => Date.parse(run.created || run.started || '');
const previousDay = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString();

export function groupRunsByDate(runs: Run[], now = new Date()): RunGroup[] {
  const today = now.toDateString(), yesterday = previousDay(now);
  const groups: Record<string, RunGroup> = {
    active: { key: 'active', label: 'Active', runs: [] },
    today: { key: 'today', label: 'Today', runs: [] },
    yesterday: { key: 'yesterday', label: 'Yesterday', runs: [] },
    earlier: { key: 'earlier', label: 'Earlier', runs: [], collapsed: true },
  };
  for (const run of runs) {
    if (isActiveRun(run)) groups.active.runs.push(run);
    else if (isTerminalRun(run)) {
      const day = new Date(runTime(run)).toDateString();
      const group = day === today ? groups.today : day === yesterday ? groups.yesterday : groups.earlier;
      group.runs.push(run);
    }
  }
  return Object.values(groups).filter(group => group.runs.length);
}

export function groupRunsByWorkflow(runs: Run[]): RunGroup[] {
  // The backend returns newest first, so first appearance determines group order and latest state.
  const groups = new Map<string, RunGroup>();
  for (const run of runs) {
    const key = isCorruptRun(run) ? 'Corrupt run records' : run.node || 'Unsaved workflow';
    if (!groups.has(key)) groups.set(key, { key, label: key, runs: [], latestState: run.state });
    groups.get(key)!.runs.push(run);
  }
  const unsaved = groups.get('Unsaved workflow');
  if (unsaved) {
    groups.delete(unsaved.key);
    groups.set(unsaved.key, unsaved);
  }
  return [...groups.values()];
}

export function cleanupRunIds(runs: Run[], scope: 'unsaved' | 'older7d' | 'filtered', filtered: Run[], now = new Date()): string[] {
  const cutoff = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  const ids: string[] = [];
  for (const run of scope === 'filtered' ? filtered : runs) {
    if (!run.id || !isTerminalRun(run)) continue;
    if (scope === 'unsaved' && !run.unsaved && !run.step) continue;
    if (scope === 'older7d' && !(runTime(run) < cutoff)) continue;
    ids.push(run.id);
  }
  return ids;
}

export function shortRunTime(iso?: string, now = new Date()): string {
  const date = new Date(iso || '');
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes());
  if (date.toDateString() === now.toDateString()) return time;
  if (date.toDateString() === previousDay(now)) return 'Yesterday ' + time;
  if (date.getFullYear() === now.getFullYear()) return date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

export function groupTriggers(rows: TriggerRow[]): { key: string; label: string; rows: TriggerRow[] }[] {
  const error: TriggerRow[] = [], on: TriggerRow[] = [], off: TriggerRow[] = [];
  for (const row of rows) (row.error ? error : row.state === 'on' ? on : off).push(row);
  return [
    { key: 'error', label: 'Errors', rows: error },
    { key: 'on', label: 'On', rows: on },
    { key: 'off', label: 'Off', rows: off },
  ].filter(group => group.rows.length);
}

export function filterPlugins(available: PluginEntry[], query: string, onlyUninstalled = true): PluginEntry[] {
  const search = query.trim().toLowerCase();
  return available.filter(plugin => (!onlyUninstalled || !plugin.installed)
    && [plugin.name, plugin.doc, plugin.source].some(text => text.toLowerCase().includes(search)));
}

export function lastFinishedStep(record?: Run): string | undefined {
  if (!record?.workflow || (!record.finished && record.state !== 'done') || Object.keys(record.workflow.outputs || {}).length) return;
  const consumed = new Set<string>();
  const visit = (value: any) => {
    if (reference(value)) consumed.add(value.slice(1).split('.')[0]);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'use' && child && typeof child === 'object' && ('steps' in child || 'inputs' in child || 'outputs' in child)) continue;
        visit(child);
      }
    }
  };
  for (const step of Object.values(record.workflow.steps || {})) {
    for (const dependency of step.after || []) consumed.add(dependency);
    visit(step.in);
  }
  let last: string | undefined, best = -1, latest = '';
  for (const [name, step] of Object.entries(record.steps || {})) {
    const rank = step.state !== 'done' ? 0 : consumed.has(name) ? 1 : 2;
    // Go records UTC times with up to nine fractional digits. Date.parse loses sub-millisecond order.
    const time = step.finished?.replace(/Z$/, '') || '';
    if (rank > best || (rank === best && time >= latest)) {
      last = name; best = rank; latest = time;
    }
  }
  return last;
}

export function runTrail(run: Run, path: string[]) {
  const trail = [{ run, label: run.node, path: [] as string[] }];
  for (const key of path) {
    const parent = trail.at(-1)!;
    const next = parent.run?.steps?.[key];
    if (!next) break;
    trail.push({ run: next, label: parent.run.workflow ? key : 'call ' + key, path: [...parent.path, key] });
  }
  return trail;
}

export function duration(run: Run, now = Date.now()): string {
  if (!run.started) return '—';
  const ms = Math.max(0, (run.finished ? Date.parse(run.finished) : now) - Date.parse(run.started));
  return ms < 1 ? '<1 ms' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

export function inputValues(workflow: Workflow, values: Values = {}): Values {
  return Object.fromEntries(Object.keys(workflow.inputs || {}).filter(name => Object.hasOwn(values, name)).map(name => [name, values[name]]));
}

export function escapeLiteralFallback(value: any, port?: Port, boxPath: Path = [], boxInputs?: BoxInputResolver): any {
  if (fileValue(value)) return value;
  if (box(port)) {
    if (!isObject(value) || !isObject(value.in)) return value;
    const captures = expressionChildren(value, port, boxInputs, boxPath)
      .map(([key, child, spec, path]) => [key, escapeLiteralFallback(child, spec, path, boxInputs)]);
    return { ...value, in: Object.fromEntries(captures) };
  }
  if (typeof value === 'string' && value.startsWith('=')) return '=' + value;
  const spec = typeof port === 'object' ? port : undefined;
  if (Array.isArray(value)) return value.map((item, i) => escapeLiteralFallback(item, spec?.item, [...boxPath, String(i)], boxInputs));
  if (!isObject(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) =>
    [key, escapeLiteralFallback(child, valueAt(spec?.fields, [key]), [...boxPath, key], boxInputs)]));
}

function escapeStepValue(value: any, port?: Port): any {
  if (!value || typeof value !== 'object') return escapeLiteralFallback(value);
  if (fileValue(value)) return structuredClone(value);
  const spec = typeof port === 'object' ? port : undefined;
  if (Array.isArray(value)) return value.map(item => escapeStepValue(item, spec?.item));
  const use = value.use;
  const inferBox = !port || kind(port) === 'any' || type(port) === 'any';
  const inline = inferBox && Object.hasOwn(value, 'use') && use && typeof use === 'object'
    && ('steps' in use || 'inputs' in use || 'outputs' in use);
  if (box(port) || inline) {
    if (!value.in) return structuredClone(value);
    const { in: captures, ...step } = value;
    return { ...structuredClone(step), in: escapeStepLiterals(captures, use?.inputs) };
  }
  return escapeStepLiterals(value, spec?.fields);
}

export function escapeStepLiterals(values: Values | undefined, ports?: Record<string, Port>): Values {
  return Object.fromEntries(Object.entries(values || {}).map(([key, value]) => [key, escapeStepValue(value, ports?.[key])]));
}

export function firstMissingRequiredInput(inputs: Record<string, Port> | undefined, values: Values = {}, order?: string[]): string | undefined {
  if (!inputs) return;
  return (order ?? Object.keys(inputs)).find(key => Object.hasOwn(inputs, key) && !isOptionalOrDefaulted(inputs[key]) && values?.[key] === undefined);
}

type RunError = string | { message: string; problems?: Problem[] };

function problemInput({ step, input }: Problem, inputs: string[]) {
  if (!step && input) return inputs.find(name => input === name || input.startsWith(name + '.'));
}

export function runMessages(error: RunError, inputs: string[]): { input?: string; message: string }[] {
  if (typeof error !== 'string' && Array.isArray(error.problems) && error.problems.length) {
    return error.problems.map(problem => {
      const step = problem.step && 'step ' + JSON.stringify(problem.step);
      const input = problem.input && 'input ' + JSON.stringify(problem.input);
      const where = [step, input].filter(Boolean).join(', ');
      return { input: problemInput(problem, inputs), message: where ? where + ': ' + problem.message : problem.message };
    });
  }
  const message = typeof error === 'string' ? error : error.message;
  return message ? [{ message }] : [];
}

export function isPartInputError(error: RunError, needed: string[]): boolean {
  return needed.length > 0 && typeof error !== 'string' && Array.isArray(error.problems) && error.problems.length > 0
    && error.problems.every(problem => problemInput(problem, needed) !== undefined);
}

export const formatPartError = (message: string): string =>
  message.replace(/(^|[\s"'])\(inline\)\//g, '$1').replace(/(^|[\s"'])\(inline\)(?=$|[\s"',:;)])/g, '$1Workflow');

export function renameObjectKey(obj: Values, from: string, to: string): Values {
  if (!Object.hasOwn(obj, from) || Object.hasOwn(obj, to)) return obj;
  return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key === from ? to : key, value]));
}

export function set(value: any, path: Path, next: any): any {
  if (!path.length) return typeof next === 'function' ? next(value) : next;
  const [key, ...rest] = path;
  const item = set(valueAt(value, [key]), rest, next);
  const copy = Array.isArray(value) ? [...value] : { ...value };
  if (Array.isArray(copy)) {
    if (item === undefined) copy.splice(Number(key), 1);
    else copy[Number(key)] = item;
  } else if (item === undefined) delete copy[key];
  else Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true });
  return copy;
}

export function boundaryCardNodeId(kind: Boundary, cardId = ''): string {
  return handle(cardId ? ['cards', kind, cardId] : [kind]);
}

export function parseBoundaryCard(nodeId: string): Pick<BoundaryCard, 'kind' | 'cardId' | 'primary'> | undefined {
  let path: Path;
  try { path = parseHandle(nodeId); } catch { return; }
  if (!Array.isArray(path)) return;
  const [head, kind, cardId] = path;
  if (path.length === 1 && (head === 'inputs' || head === 'outputs')) return { kind: head, cardId: '', primary: true };
  if (path.length === 3 && head === 'cards' && (kind === 'inputs' || kind === 'outputs') && typeof cardId === 'string' && cardId)
    return { kind, cardId, primary: false };
}

function cardSpec(id: string, ports: string[], title?: string): BoundaryCardSpec {
  const text = typeof title === 'string' ? title.trim() : '';
  return text ? { id, title: text, ports } : { id, ports };
}

// Keep implicit primary ports out of the stored order. Each explicit claim wins once, in file order.
function cardSpecs(workflow: Workflow, kind: Boundary) {
  const specs = workflow.view?.cards?.[kind], unclaimed = new Set(Object.keys(workflow[kind] || {}));
  const cards = new Map<string, BoundaryCardSpec>();
  if (Array.isArray(specs)) for (const spec of specs) {
    if (typeof spec?.id !== 'string' || cards.has(spec.id)) continue;
    const ports = Array.isArray(spec.ports) ? spec.ports.filter(name => unclaimed.delete(name)) : [];
    cards.set(spec.id, cardSpec(spec.id, ports, spec.title));
  }
  return { cards, unclaimed };
}

const boundaryTitle = (kind: Boundary) => kind === 'inputs' ? 'Inputs' : 'Outputs';

export function boundaryCards(workflow: Workflow, kind: Boundary): BoundaryCard[] {
  const { cards, unclaimed } = cardSpecs(workflow, kind);
  const primary = cards.get('') || { id: '', ports: [] };
  cards.delete('');
  return [primary, ...cards.values()].map(({ id, title, ports }) => ({
    nodeId: boundaryCardNodeId(kind, id), kind, cardId: id, primary: !id,
    title: title || boundaryTitle(kind), ports: id ? ports : [...ports, ...unclaimed],
  }));
}

function storeCards(workflow: Workflow, kind: Boundary, cards: Map<string, BoundaryCardSpec>): Workflow {
  const specs = [...cards.values()].filter(card => card.id || card.title || card.ports.length);
  const view = { ...workflow.view }, next = { ...view.cards };
  if (specs.length) next[kind] = specs;
  else delete next[kind];
  if (Object.keys(next).length) view.cards = next;
  else delete view.cards;
  return set(workflow, ['view'], Object.keys(view).length ? view : undefined);
}

function detachPorts(cards: Map<string, BoundaryCardSpec>, ports: Set<string>) {
  for (const card of cards.values()) card.ports = card.ports.filter(name => !ports.has(name));
}

export function addBoundaryCard(workflow: Workflow, kind: Boundary, title?: string, ports: string[] = [], position?: { x: number; y: number }): { workflow: Workflow; card: BoundaryCard } {
  const { cards } = cardSpecs(workflow, kind), prefix = kind === 'inputs' ? 'in' : 'out';
  let n = 2;
  while (cards.has(prefix + n)) n++;
  const id = prefix + n, moved = new Set(ports.filter(name => Object.hasOwn(workflow[kind] || {}, name)));
  detachPorts(cards, moved);
  cards.set(id, cardSpec(id, [...moved], title));
  let next = storeCards(workflow, kind, cards);
  const card = boundaryCards(next, kind).at(-1)!;
  if (position) next = set(next, ['view', 'positions', card.nodeId], position);
  return { workflow: next, card };
}

export function movePortToCard(workflow: Workflow, kind: Boundary, port: string, targetCardId: string): Workflow {
  const { cards } = cardSpecs(workflow, kind);
  if (!Object.hasOwn(workflow[kind] || {}, port) || (targetCardId && !cards.has(targetCardId))) return workflow;
  detachPorts(cards, new Set([port]));
  if (targetCardId) cards.get(targetCardId)!.ports.push(port);
  return storeCards(workflow, kind, cards);
}

export function renameBoundaryCard(workflow: Workflow, kind: Boundary, cardId: string, title: string): Workflow {
  const { cards } = cardSpecs(workflow, kind);
  if (cardId && !cards.has(cardId)) return workflow;
  cards.set(cardId, cardSpec(cardId, cards.get(cardId)?.ports || [], title));
  return storeCards(workflow, kind, cards);
}

export function removeBoundaryCard(workflow: Workflow, kind: Boundary, cardId: string): Workflow {
  const { cards } = cardSpecs(workflow, kind);
  if (!cardId || !cards.delete(cardId)) return workflow;
  const positions = { ...workflow.view?.positions };
  delete positions[boundaryCardNodeId(kind, cardId)];
  return storeCards(set(workflow, ['view', 'positions'], Object.keys(positions).length ? positions : undefined), kind, cards);
}

export function removeOrPromoteBoundaryCard(workflow: Workflow, kind: Boundary, cardId: string): {
  workflow: Workflow; nextNodeId: string; movedCount: number; targetTitle: string; promotedFrom?: string;
} | null {
  const cards = boundaryCards(workflow, kind), target = cards.find(card => card.cardId === cardId);
  if (!target) return null;
  if (!target.primary) return {
    workflow: removeBoundaryCard(workflow, kind, cardId), nextNodeId: cards[0].nodeId,
    movedCount: target.ports.length, targetTitle: cards[0].title,
  };
  const promoted = cards[1];
  if (target.ports.length || !promoted) return null;
  const specs = cardSpecs(workflow, kind).cards;
  specs.delete(promoted.cardId);
  const claimed = new Set(cards.slice(2).flatMap(card => card.ports));
  const implicit = Object.keys(workflow[kind] || {}).filter(key => !claimed.has(key));
  const ports = promoted.ports.some((key, i) => key !== implicit[i]) ? promoted.ports : [];
  specs.set('', cardSpec('', ports, promoted.title === boundaryTitle(kind) ? undefined : promoted.title));
  const positions = { ...workflow.view?.positions };
  if (positions[promoted.nodeId]) positions[target.nodeId] = positions[promoted.nodeId];
  else delete positions[target.nodeId];
  delete positions[promoted.nodeId];
  const next = storeCards(set(workflow, ['view', 'positions'], Object.keys(positions).length ? positions : undefined), kind, specs);
  return { workflow: next, nextNodeId: target.nodeId, movedCount: 0, targetTitle: promoted.title, promotedFrom: promoted.nodeId };
}

export function deleteBoundaryPort(workflow: Workflow, kind: Boundary, port: string): Workflow {
  const next = set(workflow, [kind, port], undefined);
  return workflow.view?.cards?.[kind] ? storeCards(next, kind, cardSpecs(next, kind).cards) : next;
}

export const outputPorts = (info: Description): Record<string, Port> => ({ ...Object.fromEntries(Object.keys(info.workflow?.outputs || {}).map(key => [key, 'any'])), ...info.outputs });

export function describe(use: Definition, catalog: Description[]): Description {
  if (typeof use === 'string') return catalog.find(node => node.name === use) || {};
  if (!isObject(use)) return {};
  return {
    inputs: isObject(use.inputs) ? Object.fromEntries(Object.entries(use.inputs).map(([name, port]) => [name, port ?? 'any'])) : undefined,
    outputs: Object.fromEntries(Object.keys(isObject(use.outputs) ? use.outputs : {}).map(name => [name, 'any'])),
  };
}

export function inputs(use: Definition, values: Values | undefined, catalog: Description[]): Record<string, Port> {
  return { ...Object.fromEntries(Object.keys(isObject(values) ? values : {}).map(name => [name, 'any'])), ...describe(use, catalog).inputs };
}

export function rename(workflow: Workflow, collection: 'steps' | 'inputs' | 'outputs', renames: Record<string, string>, report: Report): Workflow {
  const pairs = Object.entries(renames), to = (name: string) => Object.hasOwn(renames, name) ? renames[name] : name;
  const at = (path: Path) => valueAt(workflow, path);
  let next = workflow;
  const relocate = (where: (name: string) => Path) => {
    const present = pairs.filter(([old]) => at(where(old)) !== undefined);
    for (const [old] of present) next = set(next, where(old), undefined);
    for (const [old, name] of present) next = set(next, where(name), at(where(old)));
  };
  relocate(name => [collection, name]);
  if (collection !== 'steps' && workflow.view?.cards?.[collection]) {
    const { cards } = cardSpecs(workflow, collection);
    for (const card of cards.values()) card.ports = card.ports.map(to);
    next = storeCards(next, collection, cards);
  }
  if (collection === 'outputs') return next;
  for (const ref of report.references) {
    const from = [...ref.from];
    const i = collection === 'inputs' && from[0] === 'inputs' ? 1 : collection === 'steps' && from[0] !== 'inputs' ? 0 : -1;
    if (i < 0 || !Object.hasOwn(renames, from[i])) continue;
    const path = collection === 'steps' && ref.path[0] === 'steps' ? [ref.path[0], to(String(ref.path[1])), ...ref.path.slice(2)] : ref.path;
    from[i] = to(from[i]);
    next = set(next, path, '=' + from.join('.'));
  }
  if (collection === 'steps') {
    for (const [id, step] of Object.entries(next.steps || {}) as [string, Step][]) if (step.after) next = set(next, ['steps', id, 'after'], step.after.map(to));
    relocate(name => ['view', 'positions', handle(['steps', name])]);
  }
  return next;
}

export function unique(values: object | undefined, name: string): string {
  let result = name, n = 2;
  while (Object.hasOwn(values || {}, result)) result = name + n++;
  return result;
}

export function add(workflow: Workflow, use: string, position?: { x: number; y: number }): Workflow {
  const name = unique(workflow.steps, use.split('.').at(-1)!);
  let next = set(workflow, ['steps', name], { use });
  if (position) next = set(next, ['view', 'positions', handle(['steps', name])], position);
  return next;
}

const after = (path: Path): boolean => path.length === 3 && path[2] === 'after';
export const isListPort = (port?: Port): boolean => kind(port) === 'list';
export const isBoxPort = (port?: Port | null): boolean =>
  box(port) || (kind(port) === 'list' && port !== null && typeof port === 'object' && box(port.item));

export function orderStepInputs(inputs: Record<string, Port>): [string, Port][] {
  const data: [string, Port][] = [], boxes: [string, Port][] = [];
  for (const entry of Object.entries(inputs)) (isBoxPort(entry[1]) ? boxes : data).push(entry);
  const then = boxes.findIndex(([name]) => name === 'then'), otherwise = boxes.findIndex(([name]) => name === 'else');
  if (otherwise >= 0 && then > otherwise) [boxes[then], boxes[otherwise]] = [boxes[otherwise], boxes[then]];
  return [...data, ...boxes];
}

const isOptionalOrDefaulted = (port?: Port): boolean => typeof port === 'object' && port !== null && (!!port.optional || port.default !== undefined);
export const created = (before: Workflow, after: Workflow): string => Object.keys(after.steps!).find(name => !before.steps?.[name])!;
export type Origin = { type: 'source' | 'target'; path: Path };
export type Candidate = { source: Path; target: Path; port: string; wrapList?: boolean };
export type SpliceTry = { workflow: Workflow; paths: Path[]; port: string };
export type CardDropOption = {
  port: string; label: string; target: Path; type: string;
  append?: boolean; wrapList?: boolean; workflow: Workflow;
};

// Extend a gesture from an existing endpoint: required direct inputs first, then required list items, then optional/defaulted equivalents.
export function candidates(name: string, info: Description, origin: Origin, listTarget = false): Candidate[] {
  const { path } = origin, own = ['steps', name];
  if (origin.type === 'source') {
    if (path.length === 1) return [{ source: path, target: [...own, 'after'], port: 'after' }];
    const entries = Object.entries(info.inputs || {});
    const req = entries.filter(([, port]) => !isOptionalOrDefaulted(port));
    const opt = entries.filter(([, port]) => isOptionalOrDefaulted(port));
    const pack = (rest: Path, wrapList = false): Candidate => ({ source: path, target: [...own, ...rest], port: String(rest[1] ?? rest[0]), wrapList });
    return [
      ...req.map(([key]) => pack(['in', key])),
      ...req.filter(([, port]) => isListPort(port)).map(([key]) => pack(['in', key, '0'], true)),
      ...opt.map(([key]) => pack(['in', key])),
      ...opt.filter(([, port]) => isListPort(port)).map(([key]) => pack(['in', key, '0'], true)),
    ];
  }
  const sources: Path[] = after(path) ? [[name]] : Object.keys(outputPorts(info)).map(key => [name, key]);
  const direct: Candidate[] = sources.map(source => ({ source, target: path, port: String(source[1] ?? 'after'), wrapList: false }));
  if (!listTarget || after(path) || path.length < 4 || path[0] !== 'steps' || path[2] !== 'in') return direct;
  return [...direct, ...sources.map(source => ({ source, target: [...path, '0'], port: String(source[1] ?? 'after'), wrapList: true }))];
}

type BoxInputResolver = (boxPath: Path, use: Definition) => Record<string, Port>;

export function resolveBoxInputs(catalog: Description[], report: Report = emptyReport): BoxInputResolver {
  return (boxPath: Path, use: Definition): Record<string, Port> => ({
    ...(use ? describe(use, catalog).inputs : undefined),
    ...report.nodes[JSON.stringify(boxPath)]?.inputs,
  });
}

const isBoxBoundary = (head: string | number, rest: Path, raw: any, objPort?: Port): boolean =>
  head === 'in' && rest.length >= 1 && (
    box(objPort) || (kind(objPort) !== 'object' && kind(objPort) !== 'list' && (
      typeof raw === 'string' || (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'use'))
    ))
  );

function stepInputs(step: Step, path: Path, catalog: Description[], descriptions?: Record<string, Description>): Record<string, Port> {
  return { ...inputs(step.use, step.in, catalog), ...descriptions?.[JSON.stringify(path)]?.inputs };
}

function resolveSocketTarget(workflow: Workflow, path: Path, catalog: Description[], descriptions?: Record<string, Description>) {
  if (path[0] !== 'steps' || typeof path[1] !== 'string' || path[2] !== 'in' || typeof path[3] !== 'string') return;
  const stepPath = path.slice(0, 2);
  const step: Step | undefined = valueAt(workflow, stepPath);
  if (!step || (typeof step.use !== 'string' && !isObject(step.use))) return;
  const originPort: Port | undefined = valueAt(stepInputs(step, stepPath, catalog, descriptions), [path[3]]);
  if (originPort == null) return;
  let port: Port | undefined = originPort, raw = valueAt(step.in, [path[3]]);
  // An open object's keys have no declared port, but wiring still needs the outer default.
  for (let i = 4; i < path.length; i++) {
    if (!port || typeof port !== 'object') return { originPort };
    const source = raw !== undefined ? raw : port.default;
    const key = path[i];
    if (box(port)) {
      const name = path[i + 1];
      if (key !== 'in' || typeof name !== 'string') return { originPort };
      const child: Step | undefined = typeof source === 'string' ? { use: source } : source;
      if (!child || (typeof child.use !== 'string' && !isObject(child.use))) return { originPort };
      port = valueAt(stepInputs(child, path.slice(0, i), catalog, descriptions), [name]);
      raw = valueAt(child.in, [name]);
      i++;
    } else {
      if (isListPort(port)) {
        if (!/^(0|[1-9]\d*)$/.test(String(key))) return { originPort };
        port = port.item;
      } else {
        port = valueAt(port.fields, [key]);
      }
      raw = valueAt(source, [key]);
    }
    if (port == null) return { originPort };
  }
  return { originPort, port, raw };
}

export function portAt(workflow: Workflow, path: Path, catalog: Description[], descriptions?: Record<string, Description>): Port | undefined {
  return resolveSocketTarget(workflow, path, catalog, descriptions)?.port;
}

export function extend(workflow: Workflow, use: string, position: { x: number; y: number }, origin: Origin, catalog: Description[], report: Report = emptyReport, candidate?: FitCandidate) {
  const added = add(workflow, use, position), name = created(workflow, added);
  const boxInputs = resolveBoxInputs(catalog, report);
  const socket = origin.type === 'target' ? resolveSocketTarget(workflow, origin.path, catalog, report.nodes) : undefined;
  const listTarget = isListPort(socket?.port) && (socket?.raw === undefined || Array.isArray(socket.raw) && !socket.raw.length);
  const choices = candidates(name, describe(use, catalog), origin, listTarget);
  if (candidate?.mode === 'wire' && candidate.port) {
    const port = candidate.port, parts = port.split('.'), wrapList = !!candidate.wrap_list;
    const source = origin.type === 'target' ? [name, ...parts] : origin.path;
    const dest = origin.type === 'target' ? origin.path : ['steps', name, 'in', ...parts];
    const target = wrapList ? [...dest, '0'] : dest;
    const duplicate = choices.findIndex(choice => choice.port === port && !!choice.wrapList === wrapList);
    if (duplicate >= 0) choices.splice(duplicate, 1);
    choices.unshift({ source, target, port, wrapList });
  }
  return {
    workflow: added,
    name,
    tries: choices.map(({ source, target, port, wrapList }) => ({
      workflow: connectAt(added, source, target, socket?.originPort, wrapList, boxInputs),
      path: target,
      port,
    })),
  };
}

export function splice(
  workflow: Workflow, edgeId: string, use: string, position: { x: number; y: number } | undefined,
  catalog: Description[], report: Report = emptyReport,
): { workflow: Workflow; name: string; tries: SpliceTry[] } | null {
  const ref = report.references.find(r => handle(r.path) === edgeId);
  if (!ref || ref.from.length < 2) return null;
  const added = add(workflow, use, position), name = created(workflow, added);
  const info = describe(use, catalog), boxInputs = resolveBoxInputs(catalog, report);
  const outputs = Object.keys(outputPorts(info)), tries: SpliceTry[] = [];
  const { path } = ref;
  let targetPort: Port | undefined;
  if (path.length >= 5 && path[0] === 'steps' && path[2] === 'in') {
    const id = String(path[1]), step = workflow.steps?.[id];
    if (step) targetPort = stepInputs(step, ['steps', id], catalog, report.nodes)[String(path[3])];
  }
  for (const inc of candidates(name, info, { type: 'source', path: ref.from })) {
    const incoming = connectAt(added, inc.source, inc.target, undefined, inc.wrapList, boxInputs);
    for (const out of outputs) tries.push({
      workflow: connectAt(incoming, [name, out], path, targetPort, false, boxInputs),
      paths: [inc.target, path], port: inc.port + ' → ' + out,
    });
  }
  return { workflow: added, name, tries };
}

export function cardDropOptions(
  workflow: Workflow, sourcePath: Path, targetStep: string, catalog: Description[], report: Report = emptyReport,
): CardDropOption[] {
  const step = workflow.steps?.[targetStep];
  if (!step || !Object.hasOwn(workflow.steps!, targetStep)) return [];
  const source = String(sourcePath[0]);
  if (source !== 'inputs' && workflow.steps?.[source] && upstreamSteps(workflow, source, report).has(targetStep)) return [];
  if (sourcePath.length === 1) {
    const target = ['steps', targetStep, 'after'];
    return [{ port: 'after', label: 'after', target, type: 'after', workflow: connectAt(workflow, sourcePath, target) }];
  }
  const options: CardDropOption[] = [], boxInputs = resolveBoxInputs(catalog, report);
  const entries = Object.entries(stepInputs(step, ['steps', targetStep], catalog, report.nodes));
  entries.sort(([, a], [, b]) => Number(isOptionalOrDefaulted(a)) - Number(isOptionalOrDefaulted(b)));
  for (const [port, spec] of entries) {
    const raw = step.in?.[port], base = ['steps', targetStep, 'in', port];
    if (raw === undefined) options.push({
      port, label: port, target: base, type: type(spec),
      workflow: connectAt(workflow, sourcePath, base, spec, false, boxInputs),
    });
    if (!isListPort(spec) || typeof spec !== 'object' || (raw !== undefined && !Array.isArray(raw))) continue;
    const list = raw === undefined ? spec.default : raw;
    const wrapList = !Array.isArray(list), index = wrapList ? 0 : list.length;
    const target = [...base, String(index)];
    options.push({
      port, label: wrapList ? port + ' (list item)' : port + ' · append item ' + (index + 1),
      target, type: type(spec.item), append: true, wrapList,
      workflow: connectAt(workflow, sourcePath, target, spec, wrapList, boxInputs),
    });
  }
  return options;
}

export const quick = { width: 300, height: 320 };
// Cap the panel to the canvas, then keep it inside without moving the stored insertion point.
export function place(at: { x: number; y: number }, view: { x: number; y: number; zoom: number }, width: number, height: number) {
  const w = Math.min(quick.width, width), h = Math.min(quick.height, height);
  return { left: Math.max(0, Math.min(at.x * view.zoom + view.x, width - w)), top: Math.max(0, Math.min(at.y * view.zoom + view.y, height - h)), width: w, maxHeight: h };
}

function setWithDefaults(raw: any, path: Path, value: any, port?: Port, boxPath: Path = [], boxInputs?: BoxInputResolver): any {
  if (!path.length) return value;
  const [head, ...rest] = path;
  const objPort = typeof port === 'object' && port !== null ? port : undefined;
  const fallback = objPort?.default;
  const source = raw === undefined && fallback !== undefined ? escapeLiteralFallback(fallback, objPort, boxPath, boxInputs) : raw;
  if (isBoxBoundary(head, rest, raw, objPort)) {
    const base: Values = typeof source === 'string' ? { use: source } : isObject(source) ? source : {};
    const values = isObject(base.in) ? base.in : {};
    const childKey = String(rest[0]);
    const childPort = valueAt(boxInputs?.(boxPath, base.use), [childKey]);
    const nextChild = setWithDefaults(valueAt(values, [childKey]), rest.slice(1), value, childPort, [...boxPath, 'in', childKey], boxInputs);
    return { ...base, in: set(values, [childKey], nextChild) };
  }
  const base = Array.isArray(source) || isObject(source) ? source : kind(objPort) === 'list' ? [] : {};
  const childPort = kind(objPort) === 'list' ? objPort?.item : valueAt(objPort?.fields, [head]);
  const nextChild = setWithDefaults(valueAt(base, [head]), rest, value, childPort, [...boxPath, head], boxInputs);
  return set(base, [head], nextChild);
}

export function connectAt(workflow: Workflow, source: Path, target: Path, port?: Port, wrapList = false, boxInputs?: BoxInputResolver): Workflow {
  if (after(target)) return set(workflow, target, [...(workflow.steps?.[String(target[1])]?.after || []), source[0]]);
  const dest = wrapList ? target.slice(0, -1) : target;
  const value = wrapList ? ['=' + source.join('.')] : '=' + source.join('.');
  if (dest.length >= 5 && dest[0] === 'steps' && dest[2] === 'in' && (port !== undefined || dest[4] === 'in')) {
    const basePath = dest.slice(0, 4);
    const rawValue = valueAt(workflow, basePath);
    return set(workflow, basePath, setWithDefaults(rawValue, dest.slice(4), value, port, basePath, boxInputs));
  }
  return set(workflow, dest, value);
}

export function connect(workflow: Workflow, source: Path, target: Path, wrapList = false, fallbackList?: any[]): Workflow {
  return connectAt(workflow, source, target, Array.isArray(fallbackList) ? { type: 'list', kind: 'list', default: fallbackList } : undefined, wrapList);
}

// Only a node port introduces a new scope. Its captures still belong to the enclosing workflow.
function expressionChildren(value: Values, port: Port | undefined, boxInputs: BoxInputResolver | undefined, path: Path): [string, any, Port | undefined, Path][] {
  if (box(port)) {
    const fields = boxInputs?.(path, value.use) ?? (isObject(value.use) ? value.use.inputs : undefined);
    return Object.entries(value.in || {}).map(([key, child]) => [key, child, valueAt(fields, [key]), [...path, 'in', key]]);
  }
  const spec = typeof port === 'object' ? port : undefined;
  return Object.entries(value).map(([key, child]) => [key, child,
    spec?.kind === 'list' ? spec.item : spec?.kind === 'object' ? spec.fields?.[key] : undefined, [...path, key]]);
}

export function hasReference(value: any, port?: Port, boxInputs?: BoxInputResolver, boxPath: Path = []): boolean {
  if (!value || typeof value !== 'object') return reference(value);
  return expressionChildren(value, port, boxInputs, boxPath).some(([, child, spec, path]) => hasReference(child, spec, boxInputs, path));
}

export function decodeEscapedLiterals(value: any, port?: Port, boxInputs?: BoxInputResolver, boxPath: Path = []): any {
  if (!value || typeof value !== 'object') return typeof value === 'string' && value.startsWith('==') ? value.slice(1) : value;
  const entries = expressionChildren(value, port, boxInputs, boxPath)
    .map(([key, child, spec, path]) => [key, decodeEscapedLiterals(child, spec, boxInputs, path)] as const);
  if (Array.isArray(value)) return entries.map(([, child]) => child);
  if (box(port)) return value.in ? { ...value, in: Object.fromEntries(entries) } : value;
  return Object.fromEntries(entries);
}

export function exposedOutputName(workflow: Workflow, path: Path): string | undefined {
  const source = '=' + path.join('.');
  return Object.entries(workflow.outputs || {}).find(([, value]) => value === source)?.[0];
}

export function expose(workflow: Workflow, boundary: Boundary, step: string, port: string, description?: Port, options: {
  path?: Path; currentValue?: any; cardId?: string; newCardPosition?: { x: number; y: number }; newCardTitle?: string;
  boxInputs?: BoxInputResolver; targetPort?: Port;
} = {}): Workflow {
  const { path, currentValue, cardId, newCardPosition, newCardTitle } = options;
  const name = unique(workflow[boundary], boundary === 'outputs' ? String(path?.at(-1) ?? port) : port);
  let next: Workflow;
  if (boundary === 'inputs') {
    const target = path ?? ['steps', step, 'in', port];
    const value = currentValue !== undefined && !hasReference(currentValue, description, options.boxInputs, target)
      ? decodeEscapedLiterals(currentValue, description, options.boxInputs, target)
      : typeof description === 'object' ? description.default : undefined;
    const declaration = value === undefined ? { type: type(description) } : { type: type(description), default: value };
    next = set(workflow, ['inputs', name], declaration);
    next = connectAt(next, ['inputs', name], target, options.targetPort, false, options.boxInputs);
  } else {
    next = connectAt(workflow, path ?? [step, port], ['outputs', name]);
  }
  if (newCardPosition || newCardTitle !== undefined) return addBoundaryCard(next, boundary, newCardTitle, [name], newCardPosition).workflow;
  return cardId === undefined ? next : movePortToCard(next, boundary, name, cardId);
}

export function copy(workflow: Workflow, names: string[], report: Report, positions: Record<string, { x: number; y: number }>): string {
  let inner: Workflow = { steps: Object.fromEntries(names.map(id => [id, workflow.steps![id]])) };
  for (const ref of [...report.references].reverse()) {
    if (ref.path[0] === 'steps' && names.includes(String(ref.path[1])) && !names.includes(ref.from[0])) inner = set(inner, ref.path, undefined);
  }
  for (const id of names) if (inner.steps![id].after) inner = set(inner, ['steps', id, 'after'], inner.steps![id].after!.filter(other => names.includes(other)));
  return JSON.stringify({ ...inner, view: { positions: Object.fromEntries(names.map(id => [handle(['steps', id]), positions[handle(['steps', id])]])) } });
}

export function clipboard(text: string): Workflow | undefined {
  let clip: any;
  try { clip = JSON.parse(text); } catch { return; }
  const steps = clip?.steps;
  if (!steps || typeof steps !== 'object' || Array.isArray(steps) || !Object.keys(steps).length) return;
  if (Object.values(steps).some((step: any) => !step || typeof step !== 'object' || step.use == null)) throw new Error('Pasted steps need to be objects with a use.');
  const positions = Object.entries(clip.view?.positions || {}).filter(([, spot]: any) => Number.isFinite(spot?.x) && Number.isFinite(spot?.y));
  return { steps, view: { positions: Object.fromEntries(positions) } };
}

export function paste(workflow: Workflow, clip: Workflow, report: Report, at?: { x: number; y: number }): { workflow: Workflow; names: string[] } {
  const taken: Values = Object.assign(Object.create(null), workflow.steps), renames: Record<string, string> = Object.create(null);
  for (const id of Object.keys(clip.steps!)) { renames[id] = unique(taken, id); taken[renames[id]] = true; }
  const spots = Object.fromEntries(graph(clip, [], undefined, report).nodes.map(node => [node.id, node.position]));
  const spot = (id: string) => spots[handle(['steps', id])];
  const left = Math.min(...Object.keys(renames).map(id => spot(id).x)), top = Math.min(...Object.keys(renames).map(id => spot(id).y));
  const to = at ?? { x: left + cardGeometry.gap, y: top + cardGeometry.gap };
  const renamed = rename({ ...clip, view: undefined }, 'steps', renames, report).steps!;
  let next = workflow;
  for (const [old, id] of Object.entries(renames)) {
    next = set(set(next, ['steps', id], renamed[id]), ['view', 'positions', handle(['steps', id])], { x: spot(old).x - left + to.x, y: spot(old).y - top + to.y });
  }
  return { workflow: next, names: Object.values(renames) };
}

export function move(values: any[], from: number, to: number): any[] {
  const next = [...values];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}

export const objectFields = (port?: Port): [string, Port][] =>
  kind(port) === 'object' && port && typeof port === 'object' && port.fields ? Object.entries(port.fields) : [];

export function workflowOutputSources(workflow: Workflow, catalog: Description[], report: Report) {
  const sources: { label: string; value: string; type: string }[] = [];
  const addSource = (path: string[], port: Port) => {
    if (!canReference(path)) return;
    const label = path.join('.');
    sources.push({ label, value: '=' + label, type: type(port) });
    for (const [field, child] of objectFields(port)) addSource([...path, field], child);
  };
  for (const [name, step] of Object.entries(workflow.steps || {})) {
    const info = report.nodes[JSON.stringify(['steps', name])] || describe(step.use, catalog);
    for (const [key, port] of Object.entries(outputPorts(info))) addSource([name, key], port);
  }
  return sources;
}

export function stepLabel(step: string, scope = '(inline)'): string {
  const root = step === scope ? step : step.startsWith(scope + '/') ? step.slice(scope.length + 1) : step;
  if (root === '(inline)' || root === scope) return 'Workflow';
  return root.startsWith('(inline)/') ? root.slice('(inline)/'.length) : root;
}

export function upstreamSteps(workflow: Workflow, targetStep: string, report: Report): Set<string> {
  if (!workflow.steps?.[targetStep]) return new Set();
  const seen = new Set<string>([targetStep]), queue = [targetStep];
  while (queue.length) {
    const current = queue.shift()!;
    for (const ref of report.references) {
      if (ref.path[0] !== 'steps' || String(ref.path[1]) !== current) continue;
      if (ref.from[0] !== 'inputs' && workflow.steps?.[ref.from[0]] && !seen.has(ref.from[0])) {
        seen.add(ref.from[0]); queue.push(ref.from[0]);
      }
    }
    for (const dep of workflow.steps?.[current]?.after || []) {
      if (workflow.steps?.[dep] && !seen.has(dep)) { seen.add(dep); queue.push(dep); }
    }
  }
  return seen;
}

export function upstreamInputs(workflow: Workflow, step: string, report: Report): string[] {
  return inputsForSteps(workflow, upstreamSteps(workflow, step, report), report);
}

function inputsForSteps(workflow: Workflow, steps: Set<string>, report: Report): string[] {
  if (!steps.size) return [];
  const needed = new Set<string>();
  for (const ref of report.references) {
    if (ref.path[0] === 'steps' && steps.has(String(ref.path[1])) && ref.from[0] === 'inputs' && ref.from[1]) {
      needed.add(String(ref.from[1]));
    }
  }
  return Object.keys(workflow.inputs || {}).filter(name => needed.has(name));
}

export function upstreamScope(workflow: Workflow, targetStep: string, report: Report): {
  steps: Set<string>; inputs: string[]; nodeIds: Set<string>; edgeIds: Set<string>;
} {
  const steps = upstreamSteps(workflow, targetStep, report);
  const inputs = inputsForSteps(workflow, steps, report), needed = new Set(inputs);
  const nodeIds = new Set([...steps].map(name => handle(['steps', name]))), edgeIds = new Set<string>();
  for (const card of boundaryCards(workflow, 'inputs')) {
    if (card.ports.some(port => needed.has(port))) nodeIds.add(card.nodeId);
  }
  for (const { path, from } of report.references) {
    if (path[0] !== 'steps' || !steps.has(String(path[1]))) continue;
    if (from[0] === 'inputs' ? needed.has(from[1]) : steps.has(from[0])) edgeIds.add(handle(path));
  }
  for (const name of steps) {
    workflow.steps?.[name]?.after?.forEach((dep, i) => {
      if (steps.has(dep)) edgeIds.add(handle(['steps', name, 'after', i]));
    });
  }
  return { steps, inputs, nodeIds, edgeIds };
}

export type ExtractInputChoice = { step: string; port: string; label: string; crossing: boolean; literal: boolean; defaultValue?: any; missing?: boolean };
export type ExtractOutputChoice = { step: string; port: string; label: string; crossing: boolean; leaf: boolean };

export function extractChoices(workflow: Workflow, names: string[], report: Report, catalog: Description[] = []): { inputs: ExtractInputChoice[]; outputs: ExtractOutputChoice[] } {
  const selected = new Set(names);
  const crossingInputs = new Set<string>(), referencedInputs = new Set<string>();
  const crossingOutputs = new Set<string>(), consumedSteps = new Set<string>();
  const outputsByStep = new Map<string, Set<string>>();
  for (const name of names) {
    outputsByStep.set(name, new Set(Object.keys(report.nodes[JSON.stringify(['steps', name])]?.outputs || {})));
  }
  for (const ref of report.references) {
    const targetStep = ref.path[0] === 'steps' ? String(ref.path[1]) : '';
    const inside = selected.has(targetStep);
    const fromStep = ref.from[0];
    const fromInside = selected.has(fromStep);
    if (inside && ref.path[2] === 'in' && ref.path[3] !== undefined) {
      const key = targetStep + '.' + String(ref.path[3]);
      referencedInputs.add(key);
      if (!fromInside) crossingInputs.add(key);
    }
    if (fromInside && ref.from[1] !== undefined) {
      outputsByStep.get(fromStep)?.add(String(ref.from[1]));
      if (inside) consumedSteps.add(fromStep);
      else crossingOutputs.add(fromStep + '.' + String(ref.from[1]));
    }
  }
  for (const name of names) {
    for (const dep of workflow.steps?.[name]?.after || []) if (selected.has(dep)) consumedSteps.add(dep);
  }
  const inputs: ExtractInputChoice[] = [], seenInputs = new Set<string>();
  for (const label of crossingInputs) {
    const dot = label.indexOf('.');
    seenInputs.add(label);
    inputs.push({ step: label.slice(0, dot), port: label.slice(dot + 1), label, crossing: true, literal: false });
  }
  for (const step of names) {
    for (const [port, value] of Object.entries(workflow.steps?.[step]?.in || {})) {
      const label = step + '.' + port;
      if (value === undefined || seenInputs.has(label) || referencedInputs.has(label)) continue;
      seenInputs.add(label);
      inputs.push({ step, port, label, crossing: false, literal: true });
    }
  }
  for (const step of names) {
    const stepDef = workflow.steps?.[step];
    if (!stepDef) continue;
    const declared = report.nodes[JSON.stringify(['steps', step])]?.inputs || describe(stepDef.use, catalog).inputs || {};
    for (const [port, spec] of Object.entries(declared)) {
      const label = step + '.' + port;
      if (seenInputs.has(label) || referencedInputs.has(label)) continue;
      const obj: { optional?: boolean; default?: any } = typeof spec === 'object' && spec !== null ? spec : {};
      if (obj.optional && obj.default === undefined) continue;
      if (obj.default !== undefined) {
        seenInputs.add(label);
        inputs.push({ step, port, label, crossing: false, literal: false, defaultValue: obj.default });
      } else if (!obj.optional) {
        seenInputs.add(label);
        inputs.push({ step, port, label, crossing: false, literal: false, missing: true });
      }
    }
  }
  const outputs: ExtractOutputChoice[] = [], seenOutputs = new Set<string>();
  for (const label of crossingOutputs) {
    const dot = label.indexOf('.');
    const step = label.slice(0, dot), port = label.slice(dot + 1);
    seenOutputs.add(label);
    outputs.push({ step, port, label, crossing: true, leaf: !consumedSteps.has(step) });
  }
  for (const step of names) {
    for (const port of outputsByStep.get(step) || []) {
      const label = step + '.' + port;
      if (seenOutputs.has(label)) continue;
      seenOutputs.add(label);
      outputs.push({ step, port, label, crossing: false, leaf: !consumedSteps.has(step) });
    }
  }
  return { inputs, outputs };
}

export function diagnosticSecretName(message: string): string | undefined {
  const missing = message.match(/secret "((?:\\.|[^"\\])+)" is not stored/i);
  const command = message.match(/inode secret set\s+(?:'((?:[^']|'\\'')+)'|"((?:\\.|[^"\\])+)"|(\S+))/i);
  const quoted = missing?.[1] ?? command?.[2];
  if (quoted) {
    try { return JSON.parse('"' + quoted + '"'); } catch {}
  }
  return command?.[1]?.replaceAll("'\\''", "'") ?? command?.[3];
}

export function diagnosticAction(message: string): 'Secrets' | 'Plugins' | undefined {
  if (/store it with inode secret set|secret .* is not stored/i.test(message)) return 'Secrets';
  if (/listed but not installed|Add the plugin again/i.test(message)) return 'Plugins';
}

export function groups(catalog: Description[], search: string): [string, Description[]][] {
  const hasBoxInput = (node: Description) => Object.values(node.inputs || {}).some(isBoxPort);
  const groupOf = (node: Description) => node.workflow || node.version ? 'Your workflows' : node.name!.includes('.') ? node.name!.split('.')[0] : hasBoxInput(node) ? 'Flow control' : 'Other nodes';
  const groupRank = (name: string) => name === 'Your workflows' ? 0 : name === 'Flow control' ? 1 : 2;
  const groupOrder = (a: string, b: string) => a === b ? 0 : groupRank(a) - groupRank(b) || a.localeCompare(b);
  const query = search.trim().toLowerCase();
  if (!query) {
    const grouped = new Map<string, Description[]>();
    for (const node of catalog) {
      const name = groupOf(node);
      grouped.set(name, [...(grouped.get(name) || []), node]);
    }
    return [...grouped].sort(([a], [b]) => groupOrder(a, b));
  }
  const score = (node: Description): number => {
    const name = (node.name || '').toLowerCase();
    const suffix = name.includes('.') ? name.split('.').at(-1)! : name;
    if (name === query || suffix === query) return 0;
    if (name.startsWith(query) || suffix.startsWith(query)) return 1;
    if (name.includes(query)) return 2;
    if ((node.doc || '').toLowerCase().includes(query)) return 3;
    return -1;
  };
  const ranked = catalog.map(node => ({ node, rank: score(node), group: groupOf(node) })).filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || groupOrder(a.group, b.group) || (a.node.name || '').localeCompare(b.node.name || ''));
  const names = ranked.filter(entry => entry.rank < 3).map(entry => entry.node);
  const docs = ranked.filter(entry => entry.rank === 3).map(entry => entry.node);
  const result: [string, Description[]][] = [];
  if (names.length) result.push(['Name matches', names]);
  if (docs.length) result.push(['Description matches', docs]);
  return result;
}

export type History = { present: Workflow; past: Workflow[]; future: Workflow[]; group?: object };
export function history(state: History, action: { type: 'edit' | 'undo' | 'redo' | 'reset'; value?: Workflow | ((current: Workflow) => Workflow); group?: object }): History {
  const value = set(state.present, [], action.value);
  if (action.type === 'reset') return { present: value, past: [], future: [] };
  if (action.type === 'edit') {
    if (JSON.stringify(state.present) === JSON.stringify(value)) return state;
    return { present: value, past: action.group && action.group === state.group ? state.past : [...state.past, state.present], future: [], group: action.group };
  }
  const undo = action.type === 'undo', from = undo ? state.past : state.future, to = undo ? state.future : state.past;
  if (!from.length) return state;
  return { present: from.at(-1)!, past: undo ? from.slice(0, -1) : [...to, state.present], future: undo ? [...to, state.present] : from.slice(0, -1) };
}

export function connectionProblem(report: Report, path: Path | undefined, scope: string): Problem | undefined {
  if (!path) return report.problems[0];
  const step = path[0] === 'steps';
  const after = step && path[2] === 'after';
  const input = step ? String(after ? 'after' : path[3]) : path.slice(0, 2).join('.');
  if (!after && report.references.some(ref => !ref.bad && JSON.stringify(ref.path) === JSON.stringify(path))) return;
  return problems(report, step ? scope + '/' + path[1] : scope, input)[0]
    || (!after ? report.problems[0] || { step: scope, input, message: 'Could not connect to this input.' } : undefined);
}

export const cardGeometry = { width: 236, open: 320, header: 26, name: 20, row: 24, border: 1, padding: 16, socket: 18, gap: 32, column: 88 };

export function reveal(box: { left: number; right: number; top: number; bottom: number }, frame: { left: number; right: number; top: number; bottom: number }) {
  const shift = (start: number, end: number, low: number, high: number) => Math.max(low + cardGeometry.padding - start, Math.min(0, high - cardGeometry.padding - end));
  return { x: shift(box.left, box.right, frame.left, frame.right), y: shift(box.top, box.bottom, frame.top, frame.bottom) };
}

export function neighbour(nodes: { id: string; position: { x: number; y: number } }[], selected: string | undefined, key: string): string | undefined {
  const origin = nodes.find(node => node.id === selected)?.position;
  if (!origin) return nodes[0]?.id;
  const axis = key === 'ArrowLeft' || key === 'ArrowRight' ? 'x' : 'y', sign = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
  const distance = (node: typeof nodes[number]) => Math.hypot(node.position.x - origin.x, node.position.y - origin.y);
  return nodes.filter(node => (node.position[axis] - origin[axis]) * sign > 0).sort((a, b) => distance(a) - distance(b))[0]?.id;
}

type Link = { source: string; target: string };
type Positions = Record<string, { x: number; y: number }>;
type Sizes = Record<string, { width?: number; height?: number }>;

function indexEdges<T extends Link>(edges: T[]) {
  const incoming = new Map<string, T[]>(), outgoing = new Map<string, T[]>();
  for (const edge of edges) {
    if (!incoming.has(edge.target)) incoming.set(edge.target, []);
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    incoming.get(edge.target)!.push(edge);
    outgoing.get(edge.source)!.push(edge);
  }
  return { incoming, outgoing };
}

export function layout(ids: string[], edges: Link[], stored: Positions = {}, sizes: Sizes = {}, width = 0) {
  return prepareLayout(ids, indexEdges(edges), sizes, width)(stored);
}

function prepareLayout(ids: string[], { incoming, outgoing }: ReturnType<typeof indexEdges>, sizes: Sizes, width: number) {
  const input = handle(['inputs']), output = handle(['outputs']);
  const { width: cardWidth, gap, column } = cardGeometry;
  const nodeWidth = (id: string) => sizes[id]?.width || cardWidth;
  const height = (id: string) => sizes[id]?.height || cardGeometry.header + cardGeometry.name + 2 * (cardGeometry.row + cardGeometry.border);
  const boundaries = new Map(ids.map(id => [id, parseBoundaryCard(id)]));
  const steps = ids.filter(id => !boundaries.get(id));
  const stepIds = new Set(steps), visiting = new Set<string>(), depths = new Map<string, number>();
  const depth = (id: string): number => {
    if (depths.has(id)) return depths.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let result = 1;
    for (const { source } of incoming.get(id) || []) if (stepIds.has(source)) result = Math.max(result, 1 + depth(source));
    visiting.delete(id);
    depths.set(id, result);
    return result;
  };
  const columns = Object.fromEntries(steps.map(id => [id, depth(id)]));
  const maxCol = Math.max(0, ...Object.values(columns)) + 1;
  columns[input] = 0; columns[output] = maxCol;
  for (const [id, card] of boundaries) {
    if (!card || card.primary) continue;
    if (card.kind === 'inputs') {
      const consumers = (outgoing.get(id) || []).filter(edge => stepIds.has(edge.target));
      columns[id] = consumers.length ? Math.max(0, Math.min(...consumers.map(edge => columns[edge.target])) - 1) : 0;
    } else {
      const producers = (incoming.get(id) || []).filter(edge => stepIds.has(edge.source));
      columns[id] = producers.length ? Math.min(maxCol, Math.max(...producers.map(edge => columns[edge.source])) + 1) : maxCol;
    }
  }
  const ordered = [...ids].sort((a, b) => columns[a] - columns[b]);
  const colWidth = Array<number>(maxCol + 1).fill(cardWidth);
  for (const id of ids) colWidth[columns[id]] = Math.max(colWidth[columns[id]], nodeWidth(id));
  return (stored: Positions = {}) => {
    const positions = Object.fromEntries(ids.filter(id => stored[id]).map(id => [id, stored[id]]));
    const pinned = steps.filter(id => stored[id]);
    const left = stored[input]?.x ?? Math.min(0, ...pinned.map(id => stored[id].x - (cardWidth + column)));
    const colX = [left];
    for (let c = 1; c <= maxCol; c++) colX[c] = colX[c - 1] + colWidth[c - 1] + column;
    const right = Math.max(colX[maxCol], ...pinned.map(id => stored[id].x + nodeWidth(id) + column), steps.length ? 0 : width - cardWidth);
    for (const id of ordered) {
      if (stored[id]) continue;
      const x = columns[id] === maxCol ? right : colX[columns[id]];
      let y = 0, collision;
      while ((collision = ids.find(other => positions[other]
        && x < positions[other].x + nodeWidth(other) + gap
        && x + nodeWidth(id) + gap > positions[other].x
        && y < positions[other].y + height(other) + gap
        && y + height(id) + gap > positions[other].y))) {
        y = positions[collision].y + height(collision) + gap;
      }
      positions[id] = { x, y };
    }
    return { positions, depths: columns };
  };
}

function boundaryTarget(workflow: Workflow, kind: Boundary, key: string): NavigationTarget | undefined {
  if (!Object.hasOwn(workflow[kind] || {}, key)) return;
  const card = boundaryCards(workflow, kind).find(card => card.ports.includes(key));
  if (card) return { nodeId: card.nodeId, field: kind === 'inputs' ? ['inputs', key, 'default'] : ['outputs', key] };
}

export function draftTarget(path: Path | undefined, workflow: Workflow, draftId?: string): NavigationTarget | undefined {
  if (draftId?.includes(':')) {
    try { path = parseHandle(draftId.split(/[/:]/)[0]); } catch { return; }
  }
  if (!Array.isArray(path) || path.length < 2) return;
  const [kind, key] = path, name = String(key);
  if (kind === 'inputs' || kind === 'outputs') return boundaryTarget(workflow, kind, name);
  if (kind === 'steps' && Object.hasOwn(workflow.steps || {}, name) && workflow.steps?.[name]) {
    const field = path[2] === 'in' && path[3] !== undefined ? ['steps', name, 'in', String(path[3])] : undefined;
    return { nodeId: handle(['steps', name]), field };
  }
}

export function problemTarget(problem: Problem, workflow: Workflow, scope = '(inline)'): NavigationTarget | undefined {
  const { step, input } = problem;
  if (step === scope) {
    const [key, output] = input.split('.');
    return input.startsWith('outputs.') ? boundaryTarget(workflow, 'outputs', output) : boundaryTarget(workflow, 'inputs', key);
  }
  if (!step.startsWith(scope + '/')) return;
  const [name, enclosing] = step.slice(scope.length + 1).split('/');
  if (Object.hasOwn(workflow.steps || {}, name) && workflow.steps?.[name]) {
    const nodeId = handle(['steps', name]);
    if (enclosing === undefined && (!input || input === 'use' || input === 'after')) return { nodeId };
    return { nodeId, field: ['steps', name, 'in', (enclosing ?? input).split('.')[0]] };
  }
  if (name) return boundaryTarget(workflow, 'inputs', name.split('.')[0]);
}

export function referenceTarget(value: any, workflow: Workflow): NavigationTarget | undefined {
  if (!reference(value)) return;
  const [name, port] = value.slice(1).split('.');
  if (name === 'inputs' && port) return boundaryTarget(workflow, 'inputs', port);
  if (!name || !Object.hasOwn(workflow.steps || {}, name) || !workflow.steps?.[name]) return;
  return { nodeId: handle(['steps', name]), field: port ? [name, port] : undefined };
}

export function problems(report: Report, where: string, input?: string): Problem[] {
  return report.problems.filter(problem => input === undefined
    ? problem.step === where || problem.step.startsWith(where + '/')
    : problem.step === where && (problem.input === input || problem.input.startsWith(input + '.'))
      || problem.step === where + '/' + input || problem.step.startsWith(where + '/' + input + '/'));
}

export type WiredSubInput = { key: string; path: Path; from: Path; allPaths: Path[]; sources: Path[]; kind?: string };

export function wiredSubInputs(stepName: string, portName: string, rawValue: any, report: Report, limit = 4, port?: Port) {
  const groups = new Map<string, WiredSubInput>();
  if (isObject(rawValue) && !fileValue(rawValue) && !isBoxPort(port)) {
    const fields = new Map(objectFields(port));
    for (const { path, from } of report.references) {
      if (path.length <= 4 || path[0] !== 'steps' || path[1] !== stepName || path[2] !== 'in' || path[3] !== portName) continue;
      if (valueAt(rawValue, path.slice(4)) !== '=' + from.join('.')) continue;
      const key = String(path[4]), group = groups.get(key);
      if (group) {
        group.allPaths.push(path);
        if (!group.sources.some(source => source.join('.') === from.join('.'))) group.sources.push(from);
      } else groups.set(key, { key, path, from, allPaths: [path], sources: [from], kind: kind(fields.get(key)) });
    }
  }
  const rows = [...groups.values()], items = rows.slice(0, limit);
  return { items, overflow: rows.length - items.length, overflowPaths: rows.slice(limit).flatMap(row => row.allPaths) };
}

export type EdgeRouting = { colSpan: number; skipLane: number; laneY: number; obstacleTop: number; obstacleBottom: number };

export function graph(workflow: Workflow, catalog: Description[], record?: Run, report: Report = emptyReport, scope = '(inline)', width = 0, bounds?: Sizes) {
  return prepareGraph(workflow, catalog, record, report, scope, width, bounds)(workflow.view?.positions);
}

// Card ownership, sockets and dependencies are independent of stored drag positions.
export function prepareGraph(workflow: Workflow, catalog: Description[], record?: Run, report: Report = emptyReport, scope = '(inline)', width = 0, bounds?: Sizes) {
  const records = record?.workflow ? record.steps || {} : record ? { node: record } : {};
  const refs = activeReferences(workflow, report);
  const steps = Object.entries(workflow.steps || {}).filter(([, step]) => isObject(step));
  const inputCards = boundaryCards(workflow, 'inputs'), outputCards = boundaryCards(workflow, 'outputs');
  const owners = (cards: BoundaryCard[]) => new Map(cards.flatMap(card => card.ports.map(name => [name, card.nodeId] as const)));
  const inputCardByPort = owners(inputCards), outputCardByPort = owners(outputCards);
  const cardNode = ({ nodeId, kind, cardId, title, primary, ports }: BoundaryCard) => ({
    id: nodeId, type: 'step', position: { x: 0, y: 0 }, data: {
      kind, cardId, title, primary, record,
      ports: Object.fromEntries(ports.map(name => [name, kind === 'inputs'
        ? workflowDescription(report)?.inputs?.[name] ?? workflow.inputs![name] : workflow.outputs![name]])),
    },
  });
  const edges: { id: string; source: string; target: string; sourceHandle: string; targetHandle: string; className: string; ref?: Reference }[] = [];
  for (const ref of refs) {
    edges.push({
      id: handle(ref.path),
      source: ref.from[0] === 'inputs' ? inputCardByPort.get(ref.from[1]) ?? handle(['inputs']) : handle(['steps', ref.from[0]]),
      target: ref.path[0] === 'outputs' ? outputCardByPort.get(String(ref.path[1])) ?? handle(['outputs']) : handle(['steps', ref.path[1]]),
      sourceHandle: handle(ref.from.slice(0, 2)), targetHandle: handle(ref.path), ref,
      className: !record && ref.bad ? 'bad' : !record && ref.unchecked ? 'unchecked' : '',
    });
  }
  for (const [id, step] of steps) {
    if (!Array.isArray(step.after)) continue;
    step.after.forEach((source, i) => edges.push({
      id: handle(['steps', id, 'after', i]), source: handle(['steps', source]), target: handle(['steps', id]),
      sourceHandle: handle([source]), targetHandle: handle(['steps', id, 'after']),
      className: 'after' + (!record && problems(report, scope + '/' + id, 'after').length ? ' bad' : ''),
    }));
  }
  const index = indexEdges(edges);
  const nodes = [
    ...inputCards.map(cardNode),
    ...steps.map(([name, step]) => {
      const info = report.nodes[JSON.stringify(['steps', name])] || describe(records[name]?.workflow || step.use, catalog);
      const returned = records[name]?.outputs;
      const outputs: Record<string, Port> = { ...Object.fromEntries(Object.keys(returned || {}).map(key => [key, 'any'])), ...outputPorts(info) };
      const id = handle(['steps', name]);
      const references = (index.incoming.get(id) || []).flatMap(edge => edge.ref || []);
      const activeReport = { ...report, references };
      for (const edge of index.outgoing.get(id) || []) {
        const output = edge.ref?.from[1];
        if (output !== undefined) outputs[output] ||= 'any';
      }
      const ordered = orderStepInputs({
        ...Object.fromEntries(Object.keys(records[name]?.inputs || {}).map(key => [key, 'any'])),
        ...inputs(step.use, step.in, catalog), ...info.inputs,
      });
      const subInputs = Object.fromEntries(ordered.map(([key, port]) => [key, wiredSubInputs(name, key, step.in?.[key], activeReport, 4, port)]));
      return { id, type: 'step', position: { x: 0, y: 0 }, data: {
        kind: 'step', name, step, info, outputs, record: records[name], inputs: Object.fromEntries(ordered), subInputs,
      } };
    }),
    ...outputCards.map(cardNode),
  ];
  // Measure rows and their sockets together so they follow the same order as the closed card.
  const offsets = new Map<string, number>(), subTargets = new Map<string, WiredSubInput>();
  const sizes = Object.fromEntries(nodes.map(({ id, data }) => {
    let height = cardGeometry.header + cardGeometry.border;
    const row = (path: Path) => {
      const center = height + cardGeometry.row / 2;
      offsets.set(handle(path), center);
      height += cardGeometry.row;
      return center;
    };
    const sourceRows = (name: string, ports: Record<string, Port>) => {
      for (const [key, port] of Object.entries(ports)) {
        row([name, key]);
        for (const [field] of objectFields(port)) row([name, key, field]);
      }
    };
    if ('ports' in data) {
      if (data.kind === 'inputs') sourceRows('inputs', data.ports);
      else for (const key of Object.keys(data.ports)) row(['outputs', key]);
    } else {
      offsets.set(handle([data.name]), height + cardGeometry.name / 2);
      offsets.set(handle(['steps', data.name, 'after']), height + cardGeometry.name / 2);
      height += cardGeometry.name * (typeof data.step.doc === 'string' && data.step.doc.trim() ? 2 : 1);
      for (const [key, sub] of Object.entries(data.subInputs)) {
        const parent = row(['steps', data.name, 'in', key]);
        for (const item of sub.items) {
          const center = row(item.path);
          subTargets.set(handle(item.path), item);
          for (const path of item.allPaths.slice(1)) offsets.set(handle(path), center);
        }
        if (sub.overflow) height += cardGeometry.row;
        for (const path of sub.overflowPaths) offsets.set(handle(path), parent);
      }
      sourceRows(data.name, data.outputs);
    }
    return [id, { width: bounds?.[id]?.width ?? cardGeometry.width, height: bounds?.[id]?.height ?? height + cardGeometry.border }];
  }));
  const position = prepareLayout(nodes.map(node => node.id), index, sizes, width);
  const byId = new Map(nodes.map(node => [node.id, node.data]));
  const wires = edges.map(({ ref, ...edge }) => {
    const from = ref?.from;
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    const ports = source && ('outputs' in source ? source.outputs : source.ports);
    const parentPort = ports?.[String(parseHandle(edge.sourceHandle)[1])];
    const sub = from && from.length >= 3 ? objectFields(parentPort).find(([field]) => field === String(from[2])) : undefined;
    const port = sub ? sub[1] : parentPort;
    const sourceHandle = sub && from ? handle(from.slice(0, 3)) : edge.sourceHandle;
    const item = subTargets.get(edge.targetHandle);
    if (item) item.kind = kind(port) ?? item.kind;
    return { ...edge, sourceHandle, from,
      style: { '--type-color': `var(--type-${kind(port) || 'any'}, var(--type-any))` },
      className: edge.className + (target?.kind === 'step' && target.record?.state === 'running' ? ' running' : '')
        + (source?.record?.state === 'done' ? ' settled' : '') };
  });
  return (stored?: Positions) => {
    const { positions, depths } = position(stored);
    const cards = new Map(nodes.map(({ id, data }) => [id, {
      data, col: depths[id], expanded: !!bounds?.[id], left: positions[id].x, right: positions[id].x + sizes[id].width,
      top: positions[id].y, bottom: positions[id].y + sizes[id].height,
    }]));
    const topLanes: [number, number][][] = [], bottomLanes: [number, number][][] = [];
    const socketY = (id: string, socket: string) => positions[id].y + ((!bounds?.[id] ? offsets.get(socket) : undefined) ?? sizes[id].height / 2);
    const routing = (source: string, target: string, sourceHandle: string, targetHandle: string): EdgeRouting => {
      const src = cards.get(source), dst = cards.get(target);
      const colSpan = (dst?.col ?? 0) - (src?.col ?? 0);
      const direct = { colSpan, skipLane: 0, laneY: 0, obstacleTop: 0, obstacleBottom: 0 };
      if (!src || !dst || colSpan <= 1 || dst.left <= src.right) return direct;
      const srcY = socketY(source, sourceHandle), dstY = socketY(target, targetHandle);
      const bandTop = Math.min(src.expanded ? src.top : srcY - 8, dst.expanded ? dst.top : dstY - 8);
      const bandBottom = Math.max(src.expanded ? src.bottom : srcY + 8, dst.expanded ? dst.bottom : dstY + 8);
      const between = [...cards.values()].filter(card => src.col < card.col && card.col < dst.col
        && card.right > src.right && card.left < dst.left);
      const blocked = between.filter(card => card.bottom > bandTop && card.top < bandBottom);
      if (!blocked.length) return direct;
      let obstacleTop = Math.min(...blocked.map(card => card.top)), obstacleBottom = Math.max(...blocked.map(card => card.bottom));
      // Favor the upper lane for inputs within one lane spacing of the midpoint.
      const spacing = 14, middle = (obstacleTop + obstacleBottom) / 2;
      const above = (srcY + dstY) / 2 <= middle + (src.data.kind === 'inputs' ? spacing : 0);
      const lanes = above ? topLanes : bottomLanes;
      let index = 0;
      while (lanes[index]?.some(([a, b]) => a < dst.col && src.col < b)) index++;
      (lanes[index] ??= []).push([src.col, dst.col]);
      const offset = 18 + index * spacing;
      let laneY = above ? obstacleTop - offset : obstacleBottom + offset;
      // A detour may meet a second card stacked outside the original socket band.
      let hit;
      while ((hit = between.find(card => card.top - 12 <= laneY && laneY <= card.bottom + 12))) {
        if (above) obstacleTop = Math.min(obstacleTop, hit.top);
        else obstacleBottom = Math.max(obstacleBottom, hit.bottom);
        laneY = above ? obstacleTop - offset : obstacleBottom + offset;
      }
      return { colSpan, skipLane: above ? index + 1 : -(index + 1), laneY, obstacleTop, obstacleBottom };
    };
    return {
      nodes: nodes.map(node => ({ ...node, measured: sizes[node.id], style: { ...sizes[node.id], '--depth': depths[node.id] }, position: positions[node.id] })),
      edges: wires.map(({ from, ...edge }) => ({ ...edge, data: { ...routing(edge.source, edge.target, edge.sourceHandle, edge.targetHandle), from } })),
    };
  };
}

export function runWorkflow(run: Run, catalog: Description[]): Workflow {
  return run.workflow || { steps: { node: { use: run.node } }, outputs: Object.fromEntries(Object.keys({ ...describe(run.node, catalog).outputs, ...run.outputs }).map(name => [name, '=node.' + name])) };
}

const shortcutTable: Record<string, [string, string, string][]> = {
  'Move around': [
    ['catalog', 'Mod B', 'Toggle nodes panel'],
    ['pan', 'Space drag / Middle drag', 'Pan'], ['scroll', 'scroll / Shift scroll', 'Pan, or pan sideways'], ['pinch', 'Mod scroll / pinch', 'Zoom'],
    ['zoomIn', '+ / =', 'Zoom in'], ['zoomOut', '-', 'Zoom out'], ['fit', 'Shift Digit1', 'Fit the whole workflow'], ['fitSelected', 'Shift Digit2', 'Fit the selected steps'],
    ['walk', 'ArrowLeft / ArrowRight / ArrowUp / ArrowDown', 'Select the next step'], ['screen', 'Digit1 / Digit2 / Digit3 / Digit4 / Digit5', 'Switch screens: Canvas, Runs, When, Plugins, Secrets'],
  ],
  'Select and edit': [
    ['all', 'Mod A', 'Select all steps'], ['close', 'Escape', 'Close or go back one step'], ['delete', 'Delete / Backspace', 'Delete the selected steps or connection'],
    ['rename', 'F2', 'Rename the selected step'], ['copy', 'Mod C', 'Copy the selected steps'], ['cut', 'Mod X', 'Cut the selected steps'], ['paste', 'Mod V', 'Paste steps'],
    ['group', 'Mod G', 'Make a node'], ['undo', 'Mod Z', 'Undo'], ['redo', 'Mod Shift Z / Mod Y', 'Redo'],
  ],
  'Find and run': [['find', '/', 'Add a step here'], ['save', 'Mod S', 'Save'], ['run', 'Mod Enter', 'Run'], ['help', '? / Mod K', 'Show the shortcuts']],
};
export const shortcuts = Object.entries(shortcutTable).flatMap(([group, rows]) => rows.map(([id, keys, label]) => ({ id, group, label, keys: keys.split(' / ') })));
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const typing = ['close', 'save', 'run'];
type KeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>;

export function shortcut(event: KeyEvent, typed = false, mac = isMac): string | undefined {
  const [modifier, other] = mac ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey];
  return shortcuts.find(row => (!typed || typing.includes(row.id)) && row.keys.some(keys => {
    const parts = keys.split(' '), main = parts.pop()!;
    return modifier === parts.includes('Mod') && !other && !event.altKey && (/^\W$/.test(main) || event.shiftKey === parts.includes('Shift'))
      && (main.startsWith('Digit') ? event.code === main : event.key.toLowerCase() === main.toLowerCase());
  }))?.id;
}

export function keysText(row: { keys: string[] }, mac = isMac): string {
  const keys = row.keys.map(keys => keys.split(' ').map(part => part === 'Mod' ? mac ? '⌘' : 'Ctrl' : ({ ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' } as Values)[part] ?? part.replace('Digit', '')).join('+'));
  return keys.join(keys.every(key => key.length === 1) ? '/' : ' / ');
}
export const tip = (id: string, label?: string, mac = isMac, index?: number): string => { const row = shortcuts.find(row => row.id === id)!; return (label ?? row.label) + ' (' + keysText({ keys: index === undefined ? row.keys : [row.keys[index]] }, mac) + ')'; };
export const findShortcuts = (query: string, mac = isMac) => shortcuts.filter(row => (row.label + ' ' + keysText(row, mac)).toLowerCase().includes(query.trim().toLowerCase()));
