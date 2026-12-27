import { describe, expect, it } from 'vitest';
import { cleanupRunIds, escapeLiteralFallback, groupRunsByDate, groupRunsByWorkflow, groupTriggers, isCorruptRun, isPendingTriggerRun, isTerminalRun, portAt, renameObjectKey, runCounts, shortRunTime, tableColumns } from './model';
import { activeReferences, brief, describe as describeNode, inputs as stepInputs, orderStepInputs, shortSource, validInlineWorkflow, valueAt, wiredSubInputs } from './model';
import { cardDropOptions, diagnosticSecretName, draftTarget, escapeStepLiterals, removeOrPromoteBoundaryCard, splice, upstreamScope } from './model';
import { exposedOutputName, firstMissingRequiredInput, problemTarget, referenceTarget } from './model';
import { addBoundaryCard, boundaryCardNodeId, boundaryCards, deleteBoundaryPort, filterPlugins, lastFinishedStep, movePortToCard, parseBoundaryCard, removeBoundaryCard, renameBoundaryCard, resolveBoxInputs, workflowOutputSources } from './model';
import { add, box, candidates, extend, place, quick, canReference, connect, connectAt, connectionProblem, content, copyText, commandText, diagnosticAction, duration, emptyReport, emptyValue, expose, extractChoices, formatPartError, copy, paste, clipboard, shortcut, shortcuts, findShortcuts, keysText, tip, filterRuns, graph, groups, handle, history, inputValues, isBoxPort, isListPort, isPartInputError, kind, move, parseHandle, layout, objectFields, reference, rename, runMessages, runTrail, runWorkflow, reveal, neighbour, set, stepLabel, textPreview, type, upstreamInputs, upstreamSteps, workflowDescription, fileInput, fileLabel, fileValue, type Workflow, type Description, type Port, type Reference, type Report, type History, type Run } from './model';

it('shows literal program arguments as a command with safe quoting', () => {
  expect(commandText(['python3', 'counter.py'])).toBe('python3 counter.py');
  expect(commandText(['tool', '', 'one argument', "a'b", '$(touch marker)', 'line\nbreak', '猫.txt'])).toBe("tool '' 'one argument' 'a'\\''b' '$(touch marker)' 'line\nbreak' 猫.txt");
});

it('reads secret names from diagnostics and quoted or bare commands', () => {
  const name = 'my "token"\\key';
  expect(diagnosticSecretName('secret ' + JSON.stringify(name) + ' is not stored; store it with inode secret set other')).toBe(name);
  expect(diagnosticSecretName('inode secret set ' + JSON.stringify(name))).toBe(name);
  expect(diagnosticSecretName(commandText(['inode', 'secret', 'set', "team's key"]))).toBe("team's key");
  expect(diagnosticSecretName('Store it with INODE SECRET SET token-1 now')).toBe('token-1');
  expect(diagnosticSecretName('secret unavailable')).toBeUndefined();
});

it('keeps file paths and copied references, and shares file labels across views', () => {
  const value = { $file: 'sha256:' + 'a'.repeat(64), name: '猫 file.bin', size: 1536 };
  expect(fileInput('π folder/猫 file.bin')).toBe('π folder/猫 file.bin');
  expect(fileInput('{a filename')).toBe('{a filename');
  expect(fileInput(copyText(value))).toEqual(value);
  expect(fileValue(value)).toBe(true);
  expect(fileValue('a path')).toBe(false);
  expect(fileValue({ $file: 1 })).toBe(false);
  expect(fileLabel(value)).toBe('猫 file.bin · 1.5 kB');
  for (const [size, label] of [[999, '999 B'], [1000, '1 kB'], [1650, '1.7 kB'], [999950, '1 MB'], [1e6, '1 MB'], [1e9, '1 GB']] as const) {
    expect(fileLabel({ ...value, size })).toBe('猫 file.bin · ' + label);
  }
  expect(fileLabel({ ...value, size: 0 })).toBe('猫 file.bin · 0 B');
  expect(fileLabel('π folder/猫 file.bin')).toBe('π folder/猫 file.bin');
});

it('draws a backend-approved text-to-file connection as unchecked', () => {
  const workflow: Workflow = { inputs: { p: 'text' }, steps: { save: { use: 'file.save', in: { file: '=inputs.p', path: 'out.txt' } } } };
  const report = { ...emptyReport, references: [{ step: '(inline)/save', input: 'file', from: ['inputs', 'p'], path: ['steps', 'save', 'in', 'file'], unchecked: true }] };
  expect(graph(workflow, [{ name: 'file.save', inputs: { file: { type: 'file', kind: 'file' }, path: { type: 'text', kind: 'text' } } }], undefined, report).edges[0].className).toContain('unchecked');
});

const catalog: Description[] = [
  { name: 'text.upper', inputs: { text: 'text' }, outputs: { text: 'text' } },
  { name: 'map', inputs: { over: 'list of T', do: { type: 'node(T) gives U', kind: 'node' } }, outputs: { result: 'list of U' } },
];
const tiny: Workflow = {
  inputs: { text: 'text' },
  steps: { a: { use: 'text.upper', in: { text: '=inputs.text' } }, b: { use: 'text.upper', in: { text: '=a.text' }, after: ['a'] } },
  outputs: { text: '=b.text' },
};
const refs: Reference[] = [
  { step: '(inline)/a', input: 'text', from: ['inputs', 'text'], path: ['steps', 'a', 'in', 'text'] },
  { step: '(inline)/b', input: 'text', from: ['a', 'text'], path: ['steps', 'b', 'in', 'text'] },
  { step: '(inline)', input: 'outputs.text', from: ['b', 'text'], path: ['outputs', 'text'] },
];
const report = { ...emptyReport, references: refs };

describe('closed card labels', () => {
  const node = { type: 'node() gives text', kind: 'node' };

  it('keeps data before boxes with then before else and other inputs in their original order', () => {
    const inputs = { else: node, times: 'number', tools: { type: 'list of nodes', kind: 'list', item: node },
      if: 'bool', then: node, do: node };
    expect(orderStepInputs(inputs).map(([key]) => key)).toEqual(['times', 'if', 'then', 'tools', 'else', 'do']);
    expect(orderStepInputs({ else: 'text', then: 'text' })).toEqual([['else', 'text'], ['then', 'text']]);
  });

  it('keeps falsy scalars, collapses whitespace and keeps filenames visible', () => {
    expect([undefined, null, false, 0, '', ' \t ', '  one \n\ttwo  '].map(v => brief(v))).toEqual(['', 'null', 'false', '0', '""', '""', 'one two']);
    const file = { $file: 'sha256:abcd', name: 'expenses.csv', size: 1234 };
    expect(brief(file)).toBe(fileLabel(file));
    expect(brief('samples/2025/december/expenses.csv')).toBe('samples/…/expenses.csv');
    expect(brief('quarterly-financial-reports/expenses.csv')).toBe('quarterl…/expenses.csv');
    expect(brief('one/two/x.csv', { type: 'file', kind: 'file' })).toBe('one/…/x.csv');
    expect(brief('one/two/x.csv')).toBe('one/two/x.csv');
  });

  it('preserves prose with slashes and keeps URL hosts visible', () => {
    const prose = '{{status}} · 支出 {{total}} / 预算 {{budget}}';
    expect(brief(prose)).toBe(prose);
    expect(brief('预算内 · 支出 629 / 800', { type: 'file', kind: 'file' })).toBe('预算内 · 支出 629 / 800');
    expect(brief('https://example.com/a/file.csv')).toBe('https://example.com/a/file.csv');
    expect(brief('https://example.com/a/b/c/quarterly/expenses.csv')).toContain('https://example.com/');
  });

  it('only interprets object references in authored expressions, including nested values', () => {
    const value = { text: '=literal', other: '=hello.world' };
    expect(brief(value)).toBe('text: "=literal", other: "=hello.world"');
    expect(brief({ nested: value })).toBe('nested: text: "=literal", other: "=hello.world"');
    expect(brief({ nested: value }, undefined, true)).toBe('nested: literal, world');
    expect(brief({ use: 'data.value', in: { value } }, node)).toBe('literal, world · data.value');
    expect(brief({ use: null, value: '=a.text' })).toBe('use: null, value: "=a.text"');
  });

  it('prefers boxed notes and handles malformed boxes without throwing', () => {
    expect(brief({ doc: '  Pick\none ', use: { doc: 'inner' } }, node)).toBe('Pick one');
    expect(brief({ doc: '  ', use: { doc: ' inner\nnote ' } }, node)).toBe('inner note');
    expect(brief({ doc: 5, use: { doc: true, steps: 'bad', outputs: [1] } }, node)).toBe('0 steps → output');
    for (const use of [undefined, null, false, 0, '', []]) expect(brief({ use }, node)).toBe('Invalid box');
    for (const input of [null, true, 'text', []]) {
      expect(brief({ use: 'text.upper', in: input }, node)).toBe('Invalid box');
      expect(brief({ use: { steps: { a: { use: 'text.upper', in: input } } } }, node)).toBe('text.upper()');
    }
    for (const step of [null, 5, [], {}, { use: null }]) {
      expect(brief({ use: { steps: { a: step } } }, node)).toBe('Invalid box');
    }
  });

  it('summarizes named boxes using their bound values', () => {
    expect(brief('text.upper', node)).toBe('text.upper');
    expect(brief('=inputs.fn', node)).toBe('=inputs.fn');
    expect(brief({ use: 'text.upper' }, node)).toBe('text.upper');
    expect(brief({ use: 'data.value', in: { value: '预算内', extra: undefined } }, node)).toBe('"预算内" · data.value');
    expect(brief({ use: 'text.upper', in: { text: 'yes' } }, node)).toBe('"yes" · text.upper');
    expect(brief({ use: 'text.upper', in: { text: '=a.b' } }, node)).toBe('=a.b · text.upper');
    expect(brief({ use: 'join', in: { a: 'x', b: 0, c: false } }, node)).toBe('join(a: "x", b: 0, …)');
  });

  it('uses the inline workflow description, single expression, single step or output names', () => {
    expect(brief({ use: { ...tiny, doc: 'Uppercase\ntwice' } }, node)).toBe('Uppercase twice');
    expect(brief({ use: { outputs: { constant: 'ok' } } }, node)).toBe('→ "ok"');
    const check = { use: 'data.equal', in: { a: '=inputs.item.active', b: true } };
    expect(brief({ use: { steps: { check } } }, node)).toBe('data.equal(item.active, true)');
    expect(brief({ use: tiny }, node)).toBe('2 steps → text');
    expect(brief({ use: {} }, node)).toBe('0 steps → output');
  });

  it('samples lists and limits object previews while disambiguating references', () => {
    expect(brief([])).toBe('0 items');
    expect(brief(['red'])).toBe('1 item · red');
    expect(brief(['red', 0, false, 'blue'])).toBe('4 items · red, 0, false…');
    expect(brief([{ a: '', label: '餐饮' }, { label: '交通' }, { label: '其他' }])).toBe('3 items · 餐饮, 交通…');
    expect(brief([{ a: {}, b: [], c: null }])).toBe('1 item · {a, b}');
    expect(brief({})).toBe('{}');
    expect(brief({ budget: 0, active: false, more: 'unused' })).toBe('budget: 0, active: false +1');
    expect(brief({ a: '=inputs.budget', b: '=x.total', c: '=status.result', d: '=y.total' }, undefined, true)).toBe('budget, x.total, status +1');
  });

  it('samples lists using file labels, box arguments, readable names and keyed scalars', () => {
    const files = ['a', 'b', 'c'].map(name => ({ $file: 'sha256:' + name, name, size: 20 }));
    expect(brief(files)).toBe('3 items · a · 20 B, b · 20 B, c · 20 B');
    const boxes = ['yes', 'no', 'other'].map(text => ({ use: 'text.upper', in: { text } }));
    expect(brief(boxes, { type: 'list', kind: 'list', item: node })).toBe('3 items · "yes" · text.upper, "no" · text.upper…');
    expect(brief([{ count: 2, group: '餐饮', total: 450 }])).toBe('1 item · 餐饮');
    expect(brief([{ pass: true }, { pass: false }])).toBe('2 items · pass: true, pass: false');
    expect(brief([{ name: '=a.name', count: 0 }], undefined, true)).toBe('1 item · count: 0');
    expect(brief([{ name: '=a.name', count: 0 }])).toBe('1 item · =a.name');
  });

  it('qualifies only collisions between distinct paths, including inputs and generic step outputs', () => {
    expect(shortSource(['inputs', 'budget'])).toBe('budget');
    expect(shortSource(['inputs', 'item', 'id'])).toBe('item.id');
    for (const port of ['value', 'result', 'text', 'output', 'out']) expect(shortSource(['status', port])).toBe('status');
    expect(shortSource(['spending', 'total'])).toBe('total');
    expect(shortSource(['spending', 'value', 'key'])).toBe('value.key');
    const sources = [['inputs', 'total'], ['spending', 'total'], ['total', 'result'], ['a', 'body'], ['a', 'body']];
    expect(sources.map(path => shortSource(path, sources))).toEqual(['inputs.total', 'spending.total', 'total.result', 'body', 'body']);
    const chained = [['inputs', 'total'], ['spending', 'total'], ['req', 'spending', 'total'], ['more', 'req', 'spending', 'total']];
    expect(chained.map(path => shortSource(path, chained))).toEqual([
      'inputs.total', 'spending.total', 'req.spending.total', 'more.req.spending.total',
    ]);
  });
});

describe('workflow navigation', () => {
  const workflow: Workflow = {
    inputs: { goal: 'text', config: 'object' },
    steps: { agent: { use: 'agent' } },
    outputs: { answer: '=agent.result', details: '=agent.meta' },
    view: { cards: { inputs: [{ id: 'in2', ports: ['config'] }], outputs: [{ id: 'out2', ports: ['details'] }] } },
  };
  const target = (step: string, input: string, scope?: string) => problemTarget({ step, input, message: 'Check this field' }, workflow, scope);
  const nodeId = handle(['steps', 'agent']);
  const goal = { nodeId: handle(['inputs']), field: ['inputs', 'goal', 'default'] };
  const config = { nodeId: handle(['cards', 'inputs', 'in2']), field: ['inputs', 'config', 'default'] };

  it('resumes drafts at their enclosing field only while its owner exists', () => {
    expect(draftTarget(['steps', 'agent', 'in', 'tools', 0, 'in', 'key'], workflow))
      .toEqual({ nodeId, field: ['steps', 'agent', 'in', 'tools'] });
    expect(draftTarget(['steps', 'agent', 'use'], workflow)).toEqual({ nodeId, field: undefined });
    expect(draftTarget(['inputs', 'goal', 'default'], workflow)).toEqual(goal);
    expect(draftTarget(['inputs', 'config', 'default', 'url'], workflow)).toEqual(config);
    expect(draftTarget(['outputs', 'details', 'count'], workflow)).toEqual({
      nodeId: handle(['cards', 'outputs', 'out2']), field: ['outputs', 'details'],
    });
    for (const path of [undefined, [], ['steps'], ['steps', 'gone'], ['inputs', 'gone'], ['outputs', 'gone'], ['view', 'cards']]) {
      expect(draftTarget(path, workflow)).toBeUndefined();
    }
  });

  it('resumes inline drafts at the outer box even if the local step name also exists outside', () => {
    const local = ['steps', 'agent', 'in', 'key'], outer = ['steps', 'agent', 'in', 'tools'];
    expect(draftTarget(local, workflow, handle(outer) + ':' + handle(local))).toEqual({ nodeId, field: outer });
    expect(draftTarget(local, workflow, handle(config.field) + '/' + handle(outer) + ':' + handle(local))).toEqual(config);
    expect(draftTarget(local, workflow, handle(['steps', 'gone']) + ':' + handle(local))).toBeUndefined();
    expect(draftTarget(local, workflow, 'broken:' + handle(local))).toBeUndefined();
  });

  it('targets the step, its top-level input or the enclosing box', () => {
    for (const input of ['', 'use', 'after']) expect(target('(inline)/agent', input)).toStrictEqual({ nodeId });
    expect(target('(inline)/agent', 'goal')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'goal'] });
    expect(target('(inline)/agent', 'a.b')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'a'] });
    expect(target('(inline)/agent/model', 'key')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'model'] });
    expect(target('(inline)/agent/tools/0', 'use')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'tools'] });
    expect(target('(inline)/agent/tools.0', 'use')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'tools'] });
    expect(target('saved/agent', 'tools.1', 'saved')).toEqual({ nodeId, field: ['steps', 'agent', 'in', 'tools'] });
  });

  it('targets the owning input or output card even for nested fields', () => {
    expect(target('(inline)', 'goal')).toEqual(goal);
    expect(target('saved', 'config.url', 'saved')).toEqual(config);
    expect(target('(inline)', 'outputs.answer')).toEqual({ nodeId: handle(['outputs']), field: ['outputs', 'answer'] });
    expect(target('(inline)', 'outputs.details.count')).toEqual({
      nodeId: handle(['cards', 'outputs', 'out2']), field: ['outputs', 'details'],
    });
  });

  it('targets input defaults on their owning cards when no step has that name', () => {
    expect(target('(inline)/goal', 'use')).toEqual(goal);
    expect(target('(inline)/config.0', 'use')).toEqual(config);
    const shared = { ...workflow, inputs: { agent: 'text' } };
    expect(problemTarget({ step: '(inline)/agent', input: 'use', message: 'Unknown node' }, shared)).toStrictEqual({ nodeId });
  });

  it('ignores problems outside the scope and missing steps or boundary ports', () => {
    expect(target('saved/agent', 'goal')).toBeUndefined();
    expect(target('(inline)/missing', 'goal')).toBeUndefined();
    expect(target('(inline)/constructor', 'goal')).toBeUndefined();
    expect(target('(inline)', 'missing')).toBeUndefined();
    expect(target('(inline)', 'outputs.missing')).toBeUndefined();
  });

  it('links references to the producing step output or input default', () => {
    for (const ref of ['=agent.meta', '=agent.meta.count']) {
      expect(referenceTarget(ref, workflow)).toEqual({ nodeId, field: ['agent', 'meta'] });
    }
    expect(referenceTarget('=agent', workflow)).toEqual({ nodeId, field: undefined });
    expect(referenceTarget('=inputs.goal', workflow)).toEqual(goal);
    expect(referenceTarget('=inputs.config.url', workflow)).toEqual(config);
    for (const ref of ['==agent.meta', 'plain', null, {}, '=missing.out', '=inputs.missing', '=constructor.out']) {
      expect(referenceTarget(ref, workflow)).toBeUndefined();
    }
  });
});

describe('boundary cards', () => {
  it('merges extra cards into the primary but protects populated or sole primary cards', () => {
    const primary = renameBoundaryCard(tiny, 'inputs', '', 'Request');
    const { workflow, card } = addBoundaryCard(primary, 'inputs', 'Message', ['text'], { x: 10, y: 20 });
    expect(removeOrPromoteBoundaryCard(workflow, 'inputs', card.cardId)).toEqual({
      workflow: primary, nextNodeId: handle(['inputs']), movedCount: 1, targetTitle: 'Request',
    });
    expect(removeOrPromoteBoundaryCard(workflow, 'inputs', 'gone')).toBeNull();
    expect(removeOrPromoteBoundaryCard(addBoundaryCard(tiny, 'inputs').workflow, 'inputs', '')).toBeNull();
    expect(removeOrPromoteBoundaryCard({}, 'outputs', '')).toBeNull();
  });

  it('promotes the first extra card with its title and position, keeping later claims and other positions', () => {
    const primary = handle(['outputs']), step = handle(['steps', 'b']);
    const original = { ...tiny, outputs: { text: '=b.text', other: '=a.text' },
      view: { positions: { [primary]: { x: 1, y: 2 }, [step]: { x: 3, y: 4 } } } };
    const first = addBoundaryCard(original, 'outputs', 'Answer', ['text'], { x: 5, y: 6 });
    const second = addBoundaryCard(first.workflow, 'outputs', 'Source', ['other'], { x: 7, y: 8 });
    const result = removeOrPromoteBoundaryCard(second.workflow, 'outputs', '')!;
    expect(result).toMatchObject({ nextNodeId: primary, targetTitle: 'Answer', movedCount: 0, promotedFrom: first.card.nodeId });
    expect(result.workflow.view?.positions).toEqual({
      [primary]: { x: 5, y: 6 }, [step]: { x: 3, y: 4 }, [second.card.nodeId]: { x: 7, y: 8 },
    });
    expect(boundaryCards(result.workflow, 'outputs')).toEqual([
      { ...first.card, nodeId: primary, cardId: '', primary: true }, second.card,
    ]);
    expect(result.workflow.view?.cards?.outputs).toContainEqual({ id: '', title: 'Answer', ports: [] });
    expect(content(result.workflow)).toBe(content(original));
    expect(second.workflow.view?.positions[primary]).toEqual({ x: 1, y: 2 });
  });

  it('keeps custom port order on promotion, including the first required field', () => {
    const flow = { inputs: { a: 'text', other: 'text', b: 'text' } };
    const first = addBoundaryCard(flow, 'inputs', undefined, ['b', 'a']);
    const second = addBoundaryCard(first.workflow, 'inputs', 'More', ['other']);
    const { workflow } = removeOrPromoteBoundaryCard(second.workflow, 'inputs', '')!;
    const [primary, extra] = boundaryCards(workflow, 'inputs');
    expect(primary.ports).toEqual(['b', 'a']);
    expect(firstMissingRequiredInput(workflow.inputs, {}, primary.ports)).toBe('b');
    expect(extra).toEqual(second.card);
  });

  it('clears the old primary title and position when the promoted card has neither', () => {
    const flow = renameBoundaryCard({ ...tiny, view: { positions: { [handle(['inputs'])]: { x: 8, y: 9 } } } }, 'inputs', '', 'Old');
    const extra = addBoundaryCard(flow, 'inputs', undefined, ['text']);
    expect(removeOrPromoteBoundaryCard(extra.workflow, 'inputs', '')).toEqual({
      workflow: tiny, nextNodeId: handle(['inputs']), movedCount: 0, targetTitle: 'Inputs', promotedFrom: extra.card.nodeId,
    });
  });

  it('distinguishes cards from step IDs, sockets and invalid handles', () => {
    for (const kind of ['inputs', 'outputs'] as const) {
      expect(boundaryCardNodeId(kind)).toBe(handle([kind]));
      expect(boundaryCardNodeId(kind, 'extra')).toBe(handle(['cards', kind, 'extra']));
      for (const cardId of ['', 'extra']) {
        expect(parseBoundaryCard(boundaryCardNodeId(kind, cardId))).toEqual({ kind, cardId, primary: !cardId });
      }
    }
    for (const id of ['a', handle(['steps', 'inputs']), handle(['inputs', 'text']), handle(['cards', 'outputs', '']), handle(['cards', 'steps', 'a'])]) {
      expect(parseBoundaryCard(id)).toBeUndefined();
    }
  });

  it('keeps valid claims in order, including empty cards and ordered primary ports', () => {
    expect(boundaryCards(tiny, 'inputs')).toEqual([
      { kind: 'inputs', nodeId: handle(['inputs']), cardId: '', title: 'Inputs', primary: true, ports: ['text'] },
    ]);
    const flow: Workflow = { outputs: { a: '', b: '', c: '', d: '', e: '', f: '' }, view: { cards: { outputs: [
      { id: 'one', ports: ['b', 'gone', 'b'] }, { id: 'one', ports: ['a'] },
      { id: '', title: 'Results', ports: ['e', 'b', 'd'] },
      { id: 'two', title: '   ', ports: ['d', 'b', 'gone'] }, { id: 'three', ports: ['c'] },
    ] } } };
    expect(boundaryCards(flow, 'outputs').map(({ cardId, title, ports }) => [cardId, title, ports])).toEqual([
      ['', 'Results', ['e', 'd', 'a', 'f']], ['one', 'Outputs', ['b']], ['two', 'Outputs', []], ['three', 'Outputs', ['c']],
    ]);
  });

  it('moves and merges without changing the document or its other positions', () => {
    const at = { x: 60, y: -20 }, other = handle(['steps', 'b']);
    const original: Workflow = { ...tiny, view: { positions: { [other]: at }, note: 'keep' } };
    const first = addBoundaryCard(original, 'inputs', '  Ask  ', ['text', 'text', 'gone'], at);
    const second = addBoundaryCard(first.workflow, 'inputs', undefined, ['text']);
    expect(first.card).toMatchObject({ title: 'Ask', cardId: 'in2', ports: ['text'] });
    expect(second.card.cardId).toBe('in3');
    expect(second.workflow.view?.positions[first.card.nodeId]).toEqual(at);
    expect(content(second.workflow)).toBe(content(original));
    const ports = (flow: Workflow) => boundaryCards(flow, 'inputs').map(card => card.ports);
    expect(ports(first.workflow)).toEqual([[], ['text']]);
    expect(ports(second.workflow)).toEqual([[], [], ['text']]);
    const moved = movePortToCard(second.workflow, 'inputs', 'text', 'in2');
    expect(ports(moved)).toEqual([[], ['text'], []]);
    expect(ports(movePortToCard(moved, 'inputs', 'text', ''))).toEqual([['text'], [], []]);
    expect(removeBoundaryCard(moved, 'inputs', '')).toEqual(moved);
    const merged = removeBoundaryCard(moved, 'inputs', 'in2');
    expect(ports(merged)).toEqual([['text'], []]);
    expect(removeBoundaryCard(merged, 'inputs', 'in3')).toEqual(original);
    expect(original.view).toEqual({ positions: { [other]: at }, note: 'keep' });
  });

  it('resets titles and keeps both input and output assignments through port edits', () => {
    const inputs = addBoundaryCard(tiny, 'inputs', 'Prompt', ['text']).workflow;
    const both = addBoundaryCard(inputs, 'outputs', 'Reply', ['text']).workflow;
    const titled = renameBoundaryCard(both, 'inputs', '', '  Main ');
    expect(titled.view?.cards?.inputs).toContainEqual({ id: '', title: 'Main', ports: [] });
    const reset = renameBoundaryCard(titled, 'inputs', 'in2', ' ');
    expect(boundaryCards(reset, 'inputs').map(card => card.title)).toEqual(['Main', 'Inputs']);
    const renamed = rename(rename(reset, 'inputs', { text: 'word' }, report), 'outputs', { text: 'result' }, report);
    expect(renamed.steps?.a.in?.text).toBe('=inputs.word');
    expect(renamed.view?.cards?.inputs?.[0].ports).toEqual(['word']);
    expect(renamed.view?.cards?.outputs?.[0].ports).toEqual(['result']);
    const deleted = deleteBoundaryPort(renamed, 'outputs', 'result');
    expect(deleted.outputs).toEqual({});
    expect(deleted.view?.cards?.outputs).toEqual([{ id: 'out2', title: 'Reply', ports: [] }]);
    expect(deleted.view?.cards?.inputs).toEqual(renamed.view?.cards?.inputs);
    expect(renamed.outputs).toEqual({ result: '=b.text' });
  });

  it('routes checked sub-fields and output wires through their owners with canonical sockets', () => {
    const source = addBoundaryCard(set(tiny, refs[0].path, '=inputs.text.body'), 'inputs', 'Request', ['text']);
    const target = addBoundaryCard(source.workflow, 'outputs', 'Response', ['text']);
    const port = { type: 'object', kind: 'object', fields: { body: { type: 'text', kind: 'text' } } };
    const from = ['inputs', 'text', 'body'];
    const checked = { ...report, nodes: { null: { inputs: { text: port } } }, references: [{ ...refs[0], from }, ...refs.slice(1)] };
    const { nodes, edges } = graph(target.workflow, catalog, undefined, checked);
    expect(nodes).toHaveLength(6);
    expect(nodes.find(node => node.id === source.card.nodeId)?.data).toMatchObject({
      kind: 'inputs', primary: false, cardId: 'in2', title: 'Request', ports: { text: port },
    });
    expect(nodes.find(node => node.id === target.card.nodeId)?.data).toMatchObject({ ports: tiny.outputs, title: 'Response' });
    expect(nodes[0].data).toMatchObject({ primary: true, ports: {} });
    expect(edges[0]).toMatchObject({ source: source.card.nodeId, sourceHandle: handle(from), target: handle(['steps', 'a']) });
    expect(edges[2]).toMatchObject({ target: target.card.nodeId, targetHandle: handle(['outputs', 'text']) });
    const stale = graph(deleteBoundaryPort(target.workflow, 'inputs', 'text'), catalog, undefined, checked);
    expect(stale.edges[0].source).toBe(handle(['inputs']));
  });
});

it('matches available plugins by name, description or source and optionally includes installed ones', () => {
  const plugin = { name: 'openai', doc: 'Chat completion', source: 'github.com/example', origin: 'catalog', installed: false };
  const installed = { ...plugin, name: 'local', installed: true };
  for (const query of [' OPEN ', 'Chat', 'EXAMPLE', '']) expect(filterPlugins([plugin, installed], query)).toEqual([plugin]);
  expect(filterPlugins([plugin, installed], 'chat', false)).toEqual([plugin, installed]);
  expect(filterPlugins([plugin], 'catalog')).toEqual([]);
});

it('lists wireable step outputs and typed fields using checked descriptions and catalog fallbacks', () => {
  const flow = { steps: { ...tiny.steps, inline: { use: tiny } } };
  const reply = { type: 'object', kind: 'object', fields: { text: 'text', 'skip.me': 'any', meta: { type: 'object', kind: 'object', fields: { count: 'number' } } } };
  const nodes = { [JSON.stringify(['steps', 'a'])]: { outputs: { reply } } };
  expect(workflowOutputSources(flow, catalog, { ...emptyReport, nodes })).toEqual([
    { label: 'a.reply', value: '=a.reply', type: 'object' },
    { label: 'a.reply.text', value: '=a.reply.text', type: 'text' },
    { label: 'a.reply.meta', value: '=a.reply.meta', type: 'object' },
    { label: 'a.reply.meta.count', value: '=a.reply.meta.count', type: 'number' },
    { label: 'b.text', value: '=b.text', type: 'text' },
    { label: 'inline.text', value: '=inline.text', type: 'any' },
  ]);
});

describe('finished workflows without outputs', () => {
  const done = (finished?: string): Run => ({ node: 'text.upper', state: 'done', inputs: {}, outputs: {}, finished });
  const earlier = done('2026-01-01T00:00:01Z'), later = done('2026-01-01T00:00:02Z');
  const run = { ...later, workflow: { steps: tiny.steps }, steps: { a: later, b: earlier } };
  it('prefers completed leaves, tracking nested references and ordering but ignoring escaped literals', () => {
    const workflow = { steps: {
      first: { use: 'read' }, second: { use: 'read' }, other: { use: 'read' },
      leaf: { use: 'map', after: ['first'], in: { over: ['=second.items.0', '==other.text'] } },
    } };
    const steps = { first: later, second: later, other: later, leaf: earlier };
    expect(lastFinishedStep({ ...run, workflow, steps })).toBe('other');
    expect(lastFinishedStep({ ...run, workflow, steps: { ...steps, other: { ...later, state: 'failed' } } })).toBe('leaf');
    expect(lastFinishedStep(run)).toBe('b');
  });
  it('falls back to the latest completed step then insertion order', () => {
    expect(lastFinishedStep({ ...run, steps: { a: later, b: { ...earlier, state: 'waiting' } } })).toBe('a');
    expect(lastFinishedStep({ ...run, workflow: {}, steps: { a: later, b: earlier } })).toBe('a');
    expect(lastFinishedStep({ ...run, workflow: {}, steps: { a: done(), b: done() } })).toBe('b');
  });
  it('keeps sub-millisecond finish order and ignores references scoped to inline workflows', () => {
    const steps = { a: done('2026-01-01T00:00:01.000000001Z'), b: earlier };
    const workflow = { steps: { a: { use: 'read' }, b: { use: 'map', in: { do: { use: tiny } } } } };
    expect(lastFinishedStep({ ...run, workflow, steps })).toBe('a');
  });
  it('leaves direct node runs, ongoing workflows and declared outputs alone', () => {
    expect(lastFinishedStep()).toBeUndefined();
    expect(lastFinishedStep(later)).toBeUndefined();
    expect(lastFinishedStep({ ...run, steps: {} })).toBeUndefined();
    expect(lastFinishedStep({ ...run, state: 'running', finished: undefined })).toBeUndefined();
    expect(lastFinishedStep({ ...run, workflow: tiny })).toBeUndefined();
  });
});

describe('document edits', () => {
  it('ignores only root view for checking and choosing a saved definition', () => {
    const moved = set(tiny, ['view', 'positions', handle(['steps', 'a'])], { x: 2, y: 3 });
    expect(content(moved)).toBe(content(tiny));
    expect(JSON.stringify(moved)).not.toBe(JSON.stringify(tiny));
    const inline = set(tiny, ['steps', 'm'], { use: 'map', in: { do: { use: tiny } } });
    expect(content(set(inline, ['steps', 'm', 'in', 'do', 'use', 'view'], { x: 2 }))).not.toBe(content(inline));
    const literal = set(tiny, ['steps', 'a', 'in', 'data'], { view: 1 });
    expect(content(set(literal, ['steps', 'a', 'in', 'data', 'view'], 2))).not.toBe(content(literal));
  });
  it('adds and deletes a step without repairing dangling references', () => {
    const added = add(tiny, 'text.upper');
    expect(added.steps?.upper).toEqual({ use: 'text.upper' });
    expect(tiny.steps?.upper).toBeUndefined();
    expect(add(added, 'text.upper').steps?.upper2).toEqual({ use: 'text.upper' });
    expect(add(tiny, 'plugin.text.join').steps?.join).toEqual({ use: 'plugin.text.join' });
    const deleted = set(tiny, ['steps', 'a'], undefined);
    expect(deleted.steps.a).toBeUndefined();
    expect(deleted.steps.b.in.text).toBe('=a.text');
    expect(tiny.steps?.a).toBeDefined();
  });
  it('uses one path edit for values, inputs, outputs, boxes and positions', () => {
    for (const [path, value] of [
      [['steps', 'a', 'in', 'text'], 'hi'], [['inputs', 'n'], 'number'], [['outputs', 'n'], 2],
      [['steps', 'm', 'in', 'do', 'in', 'text'], 'ok'], [['view', 'positions', handle(['steps', 'a'])], { x: 2, y: 3 }],
    ] as [any[], any][]) {
      const changed = set(tiny, path, value);
      expect(path.reduce((part, key) => part[key], changed)).toEqual(value);
      expect(path.reduce((part, key) => part?.[key], set(changed, path, undefined))).toBeUndefined();
    }
    expect(set(['a', 'b'], ['0'], undefined)).toEqual(['b']);
    const named = set(tiny, ['steps', '__proto__'], { use: 'text.upper' });
    expect(Object.keys(named.steps)).toContain('__proto__');
    expect(Object.getPrototypeOf(named.steps)).toBe(Object.prototype);
    expect(set({ value: 1, other: 'kept' }, ['value'], (value: number) => value + 1)).toEqual({ value: 2, other: 'kept' });
  });
  it('draws a connection without deciding whether its types fit', () => {
    expect(connect(tiny, ['a', 'text'], ['steps', 'b', 'in', 'number']).steps?.b.in?.number).toBe('=a.text');
    expect(connect(tiny, ['b'], ['steps', 'a', 'after']).steps?.a.after).toEqual(['b']);
    expect(connect(tiny, ['b', 'text'], ['steps', 'a', 'in', 'after']).steps?.a.in?.after).toBe('=b.text');
    expect(connect(tiny, ['b', 'text'], ['outputs', 'after']).outputs?.after).toBe('=b.text');
  });
  it('renames exactly the reported locations, plus after and the saved position', () => {
    const flow = set(tiny, ['steps', 'm'], { use: 'map', in: { over: ['=a.text', { 'a.b': '=a.text' }], do: { use: { outputs: { text: '=a.text' } }, in: { x: '=a.text' } } } });
    const extra = [
      { ...refs[1], path: ['steps', 'm', 'in', 'over', '0'] },
      { ...refs[1], path: ['steps', 'm', 'in', 'over', '1', 'a.b'] },
      { ...refs[1], path: ['steps', 'm', 'in', 'do', 'in', 'x'] },
    ];
    const renamed = rename(flow, 'steps', { a: 'upper' }, { ...report, references: [...refs, ...extra] });
    expect(renamed.steps!.b.in!.text).toBe('=upper.text');
    expect(renamed.steps!.b.after).toEqual(['upper']);
    expect(renamed.steps!.m.in!.over).toEqual(['=upper.text', { 'a.b': '=upper.text' }]);
    expect(renamed.steps!.m.in!.do.in.x).toBe('=upper.text');
    expect(renamed.steps!.m.in!.do.use.outputs.text).toBe('=a.text');
    const chain = { steps: { a: { use: 'x', in: { t: '=inputs.i' } }, b: { use: 'y', in: { t: '=a.o', u: '=a.o' }, after: ['a'] } }, view: { positions: { [handle(['steps', 'a'])]: { x: 1, y: 2 }, [handle(['steps', 'b'])]: { x: 3, y: 4 } } } };
    const links = { ...report, references: [{ ...refs[0], path: ['steps', 'b', 'in', 't'], from: ['a', 'o'] }, { ...refs[0], path: ['steps', 'b', 'in', 'u'], from: ['a', 'o'] }] };
    const chained = rename(chain, 'steps', { a: 'b', b: 'c' }, links);
    expect(Object.keys(chained.steps!)).toEqual(['b', 'c']);
    expect(chained.steps!.c).toEqual({ use: 'y', in: { t: '=b.o', u: '=b.o' }, after: ['b'] });
    expect(chained.view!.positions).toEqual({ [handle(['steps', 'b'])]: { x: 1, y: 2 }, [handle(['steps', 'c'])]: { x: 3, y: 4 } });
    expect(rename(tiny, 'inputs', { text: 'word' }, report).steps?.a.in?.text).toBe('=inputs.word');
    expect(rename(tiny, 'outputs', { text: 'word' }, report).outputs).toEqual({ word: '=b.text' });
    const positioned = set(tiny, ['view', 'positions', handle(['steps', 'a'])], { x: 10, y: 20 });
    expect(rename(positioned, 'steps', { a: 'c' }, report).view?.positions).toEqual({ [handle(['steps', 'c'])]: { x: 10, y: 20 } });
  });
});

describe('wired object inputs', () => {
  const base = ['steps', 'show', 'in', 'values'];
  const keys = [['status', 'ok'], ['total'], ['status', 'label'], ['one'], ['two'], ['three'], ['four', 'x'], ['four', 'y']];
  const links = keys.map(parts => ({ ...refs[0], path: [...base, ...parts] }));
  const checked = { ...report, references: [...links, { ...refs[0], path: base }, ...refs] };
  const values = { status: { ok: '=inputs.text', label: '=inputs.text' }, total: '=inputs.text',
    one: '=inputs.text', two: '=inputs.text', three: '=inputs.text', four: { x: '=inputs.text', y: '=inputs.text' } };

  it('groups by the first nested key and keeps all visible and overflow handles', () => {
    const { items, overflow, overflowPaths } = wiredSubInputs('show', 'values', values, checked);
    expect(items.map(item => item.key)).toEqual(['status', 'total', 'one', 'two']);
    expect(items[0]).toEqual({ key: 'status', from: links[0].from, path: links[0].path,
      allPaths: [links[0].path, links[2].path], sources: [links[0].from] });
    expect(overflow).toBe(2);
    expect(overflowPaths).toEqual(links.slice(5).map(link => link.path));
    expect(wiredSubInputs('show', 'values', values, checked, 1).overflow).toBe(5);
  });

  it('skips box captures and verifies current bindings before grouping distinct sources', () => {
    const box = { type: 'node', kind: 'node' }, raw = { use: 'text.upper', in: { text: '=inputs.text' } };
    const captures = { ...report, references: [{ ...refs[0], path: [...base, 'in', 'text'] }] };
    expect(wiredSubInputs('show', 'values', raw, captures, 4, box).items).toEqual([]);
    const edited = { status: { ok: '=inputs.text', label: '=other.label', copy: '=inputs.text' }, total: 'literal', one: '=new.text' };
    const label = { ...links[2], from: ['other', 'label'] };
    const copy = { ...links[0], path: [...base, 'status', 'copy'] };
    const port = { type: 'object', kind: 'object', fields: { status: { type: 'text', kind: 'text' } } };
    const current = { ...report, references: [...links, label, copy] };
    expect(wiredSubInputs('show', 'values', edited, current, 4, port).items).toEqual([{
      key: 'status', kind: 'text', from: links[0].from, path: links[0].path,
      sources: [links[0].from, label.from], allPaths: [links[0].path, label.path, copy.path],
    }]);
  });

  it('colors sub-rows by their source field and ignores blank notes and boxed bindings', () => {
    const inputs = { data: { type: 'object', kind: 'object', fields: { total: { type: 'number', kind: 'number' } } } };
    const flow = { inputs, steps: { show: { doc: ' \t ', use: 'show', in: {
      values: { amount: '=inputs.data.total' }, do: { use: 'fn', in: { amount: '=inputs.data.total' } },
    } } } };
    const references = [[...base, 'amount'], ['steps', 'show', 'in', 'do', 'in', 'amount']]
      .map(path => ({ ...refs[0], path, from: ['inputs', 'data', 'total'] }));
    const catalog = [{ name: 'show', inputs: { do: { type: 'node', kind: 'node' }, values: 'object' } }];
    const card = graph(flow, catalog, undefined, { ...report, references }).nodes[1];
    expect(card.data).toMatchObject({ subInputs: { values: { items: [{ kind: 'number' }] }, do: { items: [] } } });
    expect(card.measured.height).toBe(26 + 2 + 20 + 3 * 24);
  });

  it('ignores unrelated references, whole ports, files, arrays and scalar inputs', () => {
    const empty = { items: [], overflow: 0, overflowPaths: [] };
    for (const raw of [null, undefined, false, '=inputs.text', ['=inputs.text'], { $file: 'sha256:abc' }]) {
      expect(wiredSubInputs('show', 'values', raw, checked)).toEqual(empty);
    }
    expect(wiredSubInputs('show', 'values', values, report)).toEqual(empty);
    expect(wiredSubInputs('show', 'other', values, checked)).toEqual(empty);
    expect(wiredSubInputs('other', 'values', values, checked)).toEqual(empty);
    expect(wiredSubInputs('show', 'values', values, { ...report, references: [{ ...refs[0], path: base }] })).toEqual(empty);
  });

  it('measures the step note, ordered inputs, four nested rows and one overflow row', () => {
    const flow = { inputs: tiny.inputs, steps: { show: { doc: 'Show totals', use: 'show', in: { do: 'format', values } } } };
    const nodes = [{ name: 'show', inputs: { do: { type: 'node', kind: 'node' }, values: 'object' }, outputs: { text: 'text' } }];
    const card = graph(flow, nodes, undefined, { ...report, references: links }).nodes[1];
    expect('inputs' in card.data && Object.keys(card.data.inputs)).toEqual(['values', 'do']);
    expect(card.data).toMatchObject({ subInputs: { values: wiredSubInputs('show', 'values', values, checked) } });
    expect(card.measured).toEqual({ width: 236, height: 26 + 2 + 20 + 20 + (2 + 4 + 1 + 1) * 24 });
    expect(card.style.height).toBe(card.measured.height);
  });
});

describe('wire routing', () => {
  const skipIn = { ...refs[0], path: ['steps', 'b', 'in', 'extra'] };
  const skipOut = { ...refs[2], from: ['a', 'text'], path: ['outputs', 'early'] };
  const checked = { ...report, references: [...refs, skipIn, { ...skipIn, path: ['steps', 'b', 'in', 'second'] }, skipOut] };
  const wired = { ...tiny, steps: { ...tiny.steps, b: { ...tiny.steps!.b,
    in: { extra: '=inputs.text', second: '=inputs.text', text: '=a.text' } } }, outputs: { ...tiny.outputs, early: '=a.text' } };

  it('separates obstructed input and output wires above and below the intervening cards', () => {
    const { edges } = graph(wired, catalog, undefined, checked);
    expect(edges[3].data).toEqual({ from: skipIn.from, colSpan: 2, skipLane: 1, laneY: -18, obstacleTop: 0, obstacleBottom: 96 });
    expect(edges[4].data).toMatchObject({ skipLane: 2, laneY: -32 });
    expect(edges[5].data).toEqual({ from: skipOut.from, colSpan: 2, skipLane: -1, laneY: 162, obstacleTop: 0, obstacleBottom: 144 });
    for (const edge of [...edges.slice(0, 3), edges[6]]) expect(edge.data).toMatchObject({ colSpan: 1, skipLane: 0 });
  });

  it('ignores cards outside the horizontal gap or vertical band and tolerates missing endpoints', () => {
    for (const position of [{ x: 324, y: 500 }, { x: 1200, y: 0 }]) {
      const flow = set(wired, ['view', 'positions', handle(['steps', 'a'])], position);
      expect(graph(flow, catalog, undefined, checked).edges[3].data).toMatchObject({ colSpan: 2, skipLane: 0 });
    }
    const missing = { ...skipIn, from: ['gone', 'text'] };
    const flow = set(tiny, missing.path, '=gone.text');
    expect(graph(flow, catalog, undefined, { ...report, references: [missing] }).edges[0].data.skipLane).toBe(0);
  });

  it('chooses the shorter vertical detour for step and output wires', () => {
    const flow = { ...tiny, steps: { ...tiny.steps, c: { use: 'text.upper', after: ['b'], in: { text: '=a.text' } } },
      outputs: { early: '=a.text', ...tiny.outputs } };
    const across = { ...refs[1], path: ['steps', 'c', 'in', 'text'] };
    const checked = { ...report, references: [...refs, across] };
    const upper = set(flow, ['view', 'positions', handle(['steps', 'b'])], { x: 648, y: 40 });
    expect(graph(upper, catalog, undefined, checked).edges[3].data.skipLane).toBe(1);
    expect(graph(upper, catalog, undefined, { ...report, references: [...refs, skipOut] }).edges[3].data.skipLane).toBe(1);
    const lower = set(flow, ['view', 'positions', handle(['steps', 'a'])], { x: 324, y: 60 });
    const { edges } = graph(lower, catalog, undefined, checked);
    expect(edges[2].data.skipLane).toBe(-1);
    expect(edges[3].data.skipLane).toBe(-2);
  });

  it('prefers an upper input lane near the midpoint but takes a clearly shorter lower route', () => {
    const step = { ...tiny.steps!.b, in: { text: '=a.text', extra: '=inputs.text' } };
    const flow = set(tiny, ['steps', 'b'], step);
    const checked = { ...report, references: [...refs, skipIn] };
    expect(graph(flow, catalog, undefined, checked).edges[3].data.skipLane).toBe(1);
    const lower = set(flow, ['view', 'positions', handle(['inputs'])], { x: 0, y: 40 });
    expect(graph(lower, catalog, undefined, checked).edges[3].data.skipLane).toBe(-1);
  });

  it('routes between the actual socket rows and measures open cards before layout', () => {
    const flow = { steps: {
      spending: { use: 'sum', in: { amounts: [1, 2] } },
      over: { use: 'check', after: ['spending'], doc: 'Compare' },
      report: { use: 'format', after: ['over'], in: { values: { total: '=spending.total' } } },
    } };
    const link = { ...refs[0], from: ['spending', 'total'], path: ['steps', 'report', 'in', 'values', 'total'] };
    const checked = { ...report, references: [link] };
    const direct = graph(flow, [], undefined, checked);
    expect(direct.nodes[2].measured.height).toBe(68);
    expect(direct.edges[0].data).toEqual({ from: link.from, colSpan: 2, skipLane: 0, laneY: 0, obstacleTop: 0, obstacleBottom: 0 });
    for (const endpoint of ['spending', 'report']) {
      const bounds = { [handle(['steps', endpoint])]: { width: 320, height: 500 } };
      const expanded = graph(flow, [], undefined, checked, '(inline)', 0, bounds);
      expect(expanded.edges[0].data).toMatchObject({ colSpan: 2, skipLane: -1, obstacleTop: 0, obstacleBottom: 68 });
    }
    const id = handle(['steps', 'over']);
    const open = graph(flow, [], undefined, checked, '(inline)', 0, { [id]: { width: 320, height: 200 } });
    expect(open.nodes[2].measured).toEqual({ width: 320, height: 200 });
    expect(open.nodes[3].position.x).toBe(direct.nodes[3].position.x + 84);
    expect(open.edges[0].data).toMatchObject({ skipLane: 1, laneY: -18, obstacleBottom: 200 });
    const partial = graph(flow, [], undefined, checked, '(inline)', 0, { [id]: { width: 320 } });
    expect(partial.nodes[2].measured).toEqual({ width: 320, height: 68 });
  });

  it('checks partial horizontal overlaps across the full height of expanded endpoints', () => {
    const positions = { [handle(['inputs'])]: { x: 0, y: 0 }, [handle(['steps', 'a'])]: { x: 200, y: 0 },
      [handle(['steps', 'b'])]: { x: 648, y: 0 } };
    const flow = { ...wired, view: { positions } };
    expect(graph(flow, catalog, undefined, checked).edges[3].data.skipLane).toBe(1);
    const bounds = { [handle(['inputs'])]: { height: 300 }, [handle(['steps', 'b'])]: { height: 320 } };
    expect(graph(flow, catalog, undefined, checked, '(inline)', 0, bounds).edges[3].data.skipLane).toBe(-1);
  });

  it('reuses the innermost lane for disjoint spans that meet at one column', () => {
    const step = (after: string[]) => ({ use: 'text.upper', after });
    const flow = { steps: { a: step([]), b: step(['a']), c: step(['b', 'a']), d: step(['c']), e: step(['d', 'c']) } };
    const skips = graph(flow, catalog).edges.filter(edge => edge.data.colSpan === 2);
    expect(skips.map(edge => edge.data.skipLane)).toEqual([1, 1]);
    expect(skips.map(edge => edge.data.laneY)).toEqual([-18, -18]);
  });

  it('extends both detours past stacked cards outside the original socket band', () => {
    const flow = { ...wired, steps: { ...wired.steps, upper: { use: 'text.upper' }, lower: { use: 'text.upper', after: ['a'] } },
      view: { positions: {
        [handle(['steps', 'a'])]: { x: 324, y: 0 }, [handle(['steps', 'upper'])]: { x: 324, y: -112 },
        [handle(['steps', 'b'])]: { x: 648, y: 0 }, [handle(['steps', 'lower'])]: { x: 648, y: 160 },
      } } };
    const { edges } = graph(flow, catalog, undefined, checked);
    expect(edges[3].data).toMatchObject({ skipLane: 1, laneY: -130, obstacleTop: -112 });
    expect(edges[5].data).toMatchObject({ skipLane: -1, laneY: 274, obstacleBottom: 256 });
  });
});

describe('document to graph', () => {
  it('walks only existing values in objects and arrays without indexing scalar strings', () => {
    const root = { data: [{ count: 0, active: false, value: null }, 'text'] };
    expect(valueAt(root, [])).toBe(root);
    expect(valueAt(root, ['data', 0, 'count'])).toBe(0);
    expect(valueAt(root, ['data', '0', 'active'])).toBe(false);
    expect(valueAt(root, ['data', 0, 'value'])).toBeNull();
    for (const path of [['data', 0, 'value', 'x'], ['data', 1, 0], ['data', 2], ['missing', 0], ['constructor']]) {
      expect(valueAt(root, path)).toBeUndefined();
    }
  });

  it('keeps only current bindings on edges and nested rows while the check report is stale', () => {
    const nested = { ...refs[1], path: ['steps', 'b', 'in', 'options', 'pair', 0], from: ['a', 'text', 'title'] };
    const changed = { ...nested, path: [...nested.path.slice(0, -1), 1] };
    const checked = { ...report, references: [...refs, nested, changed] };
    const flow = { ...tiny, steps: {
      a: { use: 'text.upper', in: { text: 900 } },
      b: { use: 'text.upper', after: ['a'], in: { text: '=inputs.text', options: { pair: ['=a.text.title', 'literal'] } } },
    }, outputs: {} };
    expect(activeReferences(flow, checked)).toEqual([nested]);
    const { edges, nodes } = graph(flow, catalog, undefined, checked);
    expect(edges.map(edge => edge.data.from)).toEqual([nested.from, undefined]);
    expect(edges[0].targetHandle).toBe(handle(nested.path));
    expect(nodes[2].data).toMatchObject({ subInputs: { options: { items: [{ key: 'pair', allPaths: [nested.path] }] } } });
    expect(checked.references).toHaveLength(5);
  });

  it('validates inline workflow structure before editing and tolerates malformed graph steps', () => {
    expect(validInlineWorkflow({})).toBe(true);
    expect(validInlineWorkflow({ ...tiny, doc: 'Run twice' })).toBe(true);
    expect(validInlineWorkflow({ steps: { a: { use: 'text.upper', doc: 'Title', in: {}, after: [] } } })).toBe(true);
    for (const value of [null, 0, [], { doc: 123 }, { steps: null }, { steps: [] }, { steps: 'invalid' }]) {
      expect(validInlineWorkflow(value)).toBe(false);
    }
    for (const step of [null, false, [], {}, { use: null }, { use: 'x', doc: 123 }, { use: 'x', after: 'bad' },
      { use: 'x', in: null }, { use: 'x', in: 5 }, { use: 'x', in: [] }]) {
      expect(validInlineWorkflow({ steps: { bad: step } })).toBe(false);
    }
    const broken = JSON.parse('{"steps":{"missing":null,"list":[],"empty":{},"a":{"use":"text.upper","doc":123,"after":"b"}}}');
    const { nodes, edges } = graph(broken, catalog);
    expect(nodes.map(node => parseHandle(node.id))).toEqual([['inputs'], ['steps', 'empty'], ['steps', 'a'], ['outputs']]);
    expect(nodes[2].measured.height).toBe(96);
    expect(edges).toEqual([]);
  });

  it('validates port declarations and nested inline definitions at every depth', () => {
    const wrap = (use: unknown) => ({ steps: { bad: { use } } });
    expect(validInlineWorkflow(wrap({ inputs: { x: null } }))).toBe(false);
    for (const invalid of [null, [], 42, 'bad']) {
      expect(validInlineWorkflow({ inputs: invalid })).toBe(false);
      expect(validInlineWorkflow(wrap({ outputs: invalid }))).toBe(false);
    }
    for (const port of [null, false, [], 42, { type: null }, { type: 5 }]) {
      expect(validInlineWorkflow(wrap(wrap({ inputs: { x: port } })))).toBe(false);
    }
    const inner = { inputs: { x: 'text', y: { type: 'number' }, z: {} }, outputs: { text: '=inputs.x' } };
    expect(validInlineWorkflow(wrap(wrap(inner)))).toBe(true);
  });

  it('safely describes malformed ports and ignores non-object input and output maps', () => {
    expect(kind(null)).toBeUndefined();
    expect(emptyValue(null)).toBeNull();
    expect(isBoxPort(null)).toBe(false);
    const use = JSON.parse('{"inputs":{"x":null,"text":"text"},"outputs":{"out":"=inputs.text"}}');
    expect(describeNode(use, [])).toEqual({ inputs: { x: 'any', text: 'text' }, outputs: { out: 'any' } });
    expect(use.inputs.x).toBeNull();
    expect(graph({ steps: { bad: { use } } }, []).nodes[1].data).toMatchObject({ inputs: { x: 'any', text: 'text' } });
    const malformed = JSON.parse('{"inputs":["text"],"outputs":"bad"}');
    expect(describeNode(malformed, [])).toEqual({ inputs: undefined, outputs: {} });
    expect(stepInputs(malformed, ['bad'], [])).toEqual({});
  });

  it('uses only reported references and draws after as a different line', () => {
    const flow = set(tiny, ['steps', 'b', 'in', 'data'], { word: '=a.text' });
    const result = graph(flow, catalog, undefined, report);
    expect(result.nodes.map(node => parseHandle(node.id))).toEqual([['inputs'], ['steps', 'a'], ['steps', 'b'], ['outputs']]);
    expect(result.edges.map(edge => edge.className)).toEqual(['', '', '', 'after']);
    expect(result.edges).toHaveLength(4); // An unreported string is never guessed to be a reference.
    const nested = { ...refs[1], path: ['steps', 'b', 'in', 'data', 'word'] };
    expect(parseHandle(graph(flow, catalog, undefined, { ...report, references: [nested] }).edges[0].targetHandle)).toEqual(nested.path);
  });
  it('marks bad and unchecked lines from the entries themselves', () => {
    expect(graph(tiny, catalog, undefined, { ...report, references: [{ ...refs[1], bad: true }] }).edges[0].className).toBe('bad');
    expect(graph(tiny, catalog, undefined, { ...report, references: [{ ...refs[1], unchecked: true }] }).edges[0].className).toBe('unchecked');
  });
  it('colours lines from their source port structure and shows flow only into a running step', () => {
    for (const name of ['text', 'number', 'bool', 'list', 'object', 'node', 'secret', 'any']) {
      const checked = { ...report, nodes: { [JSON.stringify(['steps', 'a'])]: { outputs: { text: { type: name, kind: name } } } } };
      const run: Run = { node: 'tiny', state: 'running', inputs: {}, outputs: {}, workflow: tiny,
        steps: { b: { node: 'text.upper', state: 'running', inputs: {}, outputs: {} } } };
      const result = graph(tiny, catalog, run, checked);
      const edge = result.edges.find(edge => edge.sourceHandle === handle(['a', 'text']))!;
      expect(edge.style['--type-color']).toBe(`var(--type-${name}, var(--type-any))`);
      expect(edge.className).toContain('running');
      expect(result.edges[0].className).not.toContain('running');
      expect(result.edges.find(edge => edge.target === handle(['outputs']))!.className).not.toContain('running');
    }
  });
  it('shows bound ports supplied by the checker', () => {
    const flow: Workflow = { steps: { m: { use: 'map' } } };
    const nodes = { [JSON.stringify(['steps', 'm'])]: { inputs: { over: 'list of text', do: 'node(text) gives text' }, outputs: { result: 'list of text' } } };
    const m = graph(flow, catalog, undefined, { ...emptyReport, nodes }).nodes[1];
    expect('outputs' in m.data && m.data.outputs?.result).toBe('list of text');
    expect('inputs' in m.data && m.data.inputs?.do).toBe('node(text) gives text');
  });
  it('uses recorded ports and positions without changing the snapshot', () => {
    const flow = set(tiny, ['view', 'positions', handle(['steps', 'a'])], { x: 7, y: 9 });
    const result = graph(flow, [], { node: 'tiny', state: 'done', inputs: { text: 'hi' }, outputs: {}, workflow: flow, steps: { a: { node: 'text.upper', state: 'done', inputs: { text: 'hi' }, outputs: { text: 'HI' } } } }, report);
    const a = result.nodes.find(node => node.id === handle(['steps', 'a']))!;
    expect(a.position).toEqual({ x: 7, y: 9 });
    expect('record' in a.data && a.data.record?.outputs?.text).toBe('HI');
    expect('record' in result.nodes[0].data && result.nodes[0].data.record?.inputs?.text).toBe('hi');
    expect('outputs' in a.data && a.data.outputs).toEqual({ text: 'any' });
    expect(flow).toEqual(set(tiny, ['view', 'positions', handle(['steps', 'a'])], { x: 7, y: 9 }));
    expect(runWorkflow({ node: 'text.upper', state: 'done', inputs: { text: 'hi' }, outputs: { text: 'HI' } }, catalog).steps?.node.use).toBe('text.upper');
  });
  it('keeps a box type when showing a run', () => {
    const m = graph({ steps: { m: { use: 'map' } } }, catalog, { node: 'tiny', state: 'done', inputs: {}, outputs: {}, workflow: { steps: { m: { use: 'map' } } }, steps: { m: { node: 'map', state: 'done', inputs: { do: { use: 'text.upper' }, over: ['hi'] }, outputs: { result: ['HI'] } } } }).nodes[1];
    expect('inputs' in m.data && m.data.inputs?.do).toEqual({ type: 'node(T) gives U', kind: 'node' });
  });
  it('shows recorded boundary values and hides current checker markings in a run', () => {
    const run: Run = { node: 'tiny', state: 'done', inputs: { text: 'hi' }, outputs: { text: 'HI' }, workflow: tiny };
    const checked = { ...report, references: refs.map(ref => ({ ...ref, bad: true, unchecked: true })), problems: [{ step: '(inline)/b', input: 'after', message: 'changed today' }],
      nodes: { null: { inputs: { text: { type: 'text', kind: 'text' } } } } };
    const result = graph(tiny, catalog, run, checked);
    expect(result.edges.map(edge => edge.className.trim())).toEqual(['settled', '', '', 'after']);
    expect(result.nodes[0].data).toMatchObject({ ports: checked.nodes.null.inputs, record: run });
    expect(result.nodes.at(-1)?.data).toMatchObject({ record: run });
  });
  it('keeps the closed footprint and automatic positions through every run state', () => {
    const before = graph(tiny, catalog, undefined, report);
    const geometry = (result: ReturnType<typeof graph>) => result.nodes.map(({ id, position, style }) => ({ id, position, style }));
    for (const state of ['waiting', 'running', 'done', 'failed']) {
      const run: Run = { node: 'tiny', workflow: tiny, state, inputs: { text: 'hi' }, outputs: { text: 'HI' },
        steps: Object.fromEntries(['a', 'b'].map(name => [name, { node: 'text.upper', state, inputs: { text: 'hi' }, outputs: state === 'done' ? { text: 'HI' } : {} }])) };
      const result = graph(tiny, catalog, run, report);
      expect(geometry(result)).toEqual(geometry(before));
      expect(result.edges.filter(edge => edge.className.includes('settled'))).toHaveLength(state === 'done' ? 4 : 0);
      expect(result.nodes.map(node => node.style['--depth'])).toEqual([0, 1, 2, 3]);
    }
    expect(before.nodes[1].style).toMatchObject({ width: 236, height: 96 });
  });
  it('does not restore a renamed input from the previous check report', () => {
    const renamed = rename(tiny, 'inputs', { text: 'word' }, report);
    const checked = { ...report, nodes: { null: { inputs: { text: { type: 'text', kind: 'text' } } } } };
    expect(graph(renamed, catalog, undefined, checked).nodes[0].data).toMatchObject({ ports: { word: 'text' } });
    const root = graph(renamed, catalog, undefined, checked).nodes[0].data;
    expect('ports' in root && Object.keys(root.ports)).toEqual(['word']);
  });
  it('keeps a standalone node’s declared outputs visible before it returns', () => {
    const run: Run = { node: 'text.upper', state: 'running', inputs: { text: 'hi' }, outputs: {} };
    expect(runWorkflow(run, catalog)).toEqual(runWorkflow({ ...run, state: 'done', outputs: { text: 'HI' } }, catalog));
  });
  it('handles escaped text, identifiers and both port forms', () => {
    expect(parseHandle(handle(['steps', 'a"雪', 'in', 'x']))).toEqual(['steps', 'a"雪', 'in', 'x']);
    expect(handle(['x'])).not.toContain('"');
    expect(reference('=a.text')).toBe(true);
    expect(reference('==a.text')).toBe(false);
    expect(box({ type: 'node() gives T', kind: 'node' })).toBe(true);
    expect(box('node() gives T')).toBe(false);
    expect(kind({ type: 'arbitrary display text', kind: 'number' })).toBe('number');
    expect(type('number')).toBe('number');
    expect(type({ type: 'bool', default: false })).toBe('bool');
  });
});

describe('running and values', () => {
  it('escapes literal equals signs at every depth without changing saved inputs or file references', () => {
    const file = { $file: 'sha256:abc', name: '=name', size: 10 };
    const inputs = { prompt: '=literal', data: ['==text', { key: '=inputs.key' }, null, false, 0, 'text'], file };
    const copy = escapeStepLiterals(inputs);
    expect(copy).toEqual({ prompt: '==literal', data: ['===text', { key: '==inputs.key' }, null, false, 0, 'text'], file });
    expect(copy.file).not.toBe(file);
    copy.data[1].key = 'changed';
    expect(inputs.data[1]).toEqual({ key: '=inputs.key' });
    expect(inputs.prompt).toBe('=literal');
    expect(escapeStepLiterals(undefined)).toEqual({});
  });

  it('preserves inline workflow expressions while escaping captures with or without port descriptions', () => {
    const node = { type: 'node', kind: 'node' };
    const use = {
      inputs: { item: 'text', transform: node },
      steps: { upper: { use: 'text.upper', in: { text: '=inputs.item' } } },
      outputs: { original: '=inputs.item', result: '=upper.text' },
    };
    const fn = { use, in: { item: '=literal', transform: { use: 'text.upper', in: { text: '=input' }, label: '=keep' } } };
    const expected = { use, in: { item: '==literal', transform: { use: 'text.upper', in: { text: '==input' }, label: '=keep' } } };
    expect(escapeStepLiterals({ fn }, { fn: node })).toEqual({ fn: expected });
    expect(escapeStepLiterals({ fn }, { fn: 'any' })).toEqual({ fn: expected });
    const copy = escapeStepLiterals({ fn });
    expect(copy.fn).toEqual(expected);
    expect(copy.fn.use).not.toBe(use);
    expect(fn.in.item).toBe('=literal');
  });

  it('escapes workflow-shaped object data while preserving boxed workflow expressions', () => {
    const data = { use: { inputs: {} }, message: '=event.foo' };
    const fn = { use: { outputs: { result: '=inputs.item' } } };
    const ports = { data: { type: 'object', kind: 'object' }, fn: { type: 'node', kind: 'node' } };
    const escaped = escapeStepLiterals({ data, fn }, ports);
    expect(escaped.data).toEqual({ ...data, message: '==event.foo' });
    expect(escaped.fn.use.outputs.result).toBe('=inputs.item');
  });

  it('uses list and object port shapes to distinguish boxed steps from literal objects', () => {
    const ports = { rows: { type: 'list', kind: 'list', item: { type: 'object', kind: 'object',
      fields: { fn: { type: 'node', kind: 'node' } } } } };
    const value = { use: 'text.upper', in: { text: '=data' }, label: '=label' };
    expect(escapeStepLiterals({ rows: [{ fn: value, data: value }] }, ports)).toEqual({ rows: [{
      fn: { ...value, in: { text: '==data' } },
      data: { ...value, in: { text: '==data' }, label: '==label' },
    }] });
  });

  it('finds the first missing required input in display order, skipping stale and optional entries', () => {
    const inputs = {
      label: { type: 'text', optional: true }, flag: { type: 'bool', default: false },
      count: { type: 'number', default: 0 }, first: 'text', second: { type: 'text' },
    };
    const order = ['gone', 'label', 'flag', 'count', 'second', 'first'];
    expect(firstMissingRequiredInput(inputs)).toBe('first');
    expect(firstMissingRequiredInput(inputs, {}, order)).toBe('second');
    expect(firstMissingRequiredInput(inputs, { second: '', first: undefined }, order)).toBe('first');
    expect(firstMissingRequiredInput(inputs, {}, [])).toBeUndefined();
    expect(firstMissingRequiredInput(undefined, {}, order)).toBeUndefined();
    for (const value of [false, 0, '', null, [], {}]) {
      expect(firstMissingRequiredInput(inputs, { first: value, second: value })).toBeUndefined();
    }
  });

  const waiting: Run = { node: 'tiny', state: 'waiting', inputs: {}, outputs: {} };
  it('selects runs and their breadcrumb paths from the original record tree at any depth', () => {
    const leaf: Run = { ...waiting, node: 'text.upper' };
    const inside: Run = { ...waiting, node: 'upper', workflow: { inputs: { text: 'text' }, steps: { upper: { use: 'text.upper', in: { text: '=inputs.text' } } }, outputs: { text: '=upper.text' } }, steps: { upper: leaf } };
    const map: Run = { ...waiting, node: 'map', steps: { '1': inside } };
    const root: Run = { ...waiting, node: 'map_words', workflow: { steps: { words: { use: 'map', in: { over: ['hi'], do: 'upper' } } }, outputs: { words: '=words.result' } }, steps: { words: map } };
    const path = ['words', '1', 'upper'];
    const trail = runTrail(root, path);
    expect(trail.map(entry => entry.label)).toEqual(['map_words', 'words', 'call 1', 'upper']);
    expect(trail.map(entry => entry.path)).toEqual([[], ['words'], ['words', '1'], path]);
    expect(trail.map(entry => entry.run)).toEqual([root, map, inside, leaf]);
    expect(trail.at(-1)?.run).toBe(leaf);
    expect(runTrail(root, trail[2].path).at(-1)?.run).toBe(inside);
    expect(runTrail(root, ['words', 'missing', 'upper'])).toEqual(trail.slice(0, 2));
    expect(runTrail(root, [...path, 'not-loaded'])).toEqual(trail);
    expect(runTrail(root, [])).toEqual([{ run: root, label: 'map_words', path: [] }]);
    expect(path).toEqual(['words', '1', 'upper']);
  });
  it('keeps plain recorded inputs out of a single-node diagram’s binding syntax', () => {
    const record = { ...waiting, inputs: { value: '=node.value' }, outputs: { value: '=node.value' } };
    expect(runWorkflow(record, catalog)).toEqual({ steps: { node: { use: 'tiny' } }, outputs: { value: '=node.value' } });
    expect(record.inputs).toEqual({ value: '=node.value' });
  });
  it('projects remembered inputs without treating values as workflow binding syntax', () => {
    const workflow = { inputs: { text: { type: 'text', default: 'hi' }, n: 'number', flag: 'bool', data: 'object' } };
    const values = { text: '=plain text', n: 0, flag: false, data: { x: [1] }, removed: 2 };
    expect(inputValues(workflow, values)).toEqual({ text: '=plain text', n: 0, flag: false, data: { x: [1] } });
    expect(inputValues(workflow)).toEqual({});
    expect(inputValues({}, values)).toEqual({});
  });
  it('matches only structured workflow input problems to their exact or enclosing ports', () => {
    const inputs = ['text', 'data', 'tools', 'team/tools', 'a"b'];
    const problems = ['text', 'data.count', 'tools.0.use', 'team/tools.0.use', 'a"b'].map(input => ({
      step: '', input, message: 'Invalid value',
    }));
    const error = { message: 'Run rejected', problems };
    expect(runMessages(error, inputs)).toEqual(problems.map(({ input }, index) => ({
      message: 'input ' + JSON.stringify(input) + ': Invalid value', input: inputs[index],
    })));
    expect(isPartInputError(error, inputs)).toBe(true);
    expect(isPartInputError(error, [])).toBe(false);
    expect(isPartInputError(error, ['text'])).toBe(false);
    for (const problem of [
      { step: 'flow/z', input: 'text', message: 'missing' },
      { step: '', input: 'texts', message: 'unknown' },
      { step: '', input: '', message: 'general' },
    ]) {
      const mixed = { ...error, problems: [...problems, problem] };
      expect(runMessages(mixed, inputs).at(-1)?.input).toBeUndefined();
      expect(isPartInputError(mixed, inputs)).toBe(false);
    }
    expect(runMessages({ ...error, problems: [{ step: 'flow/z', input: 'text', message: 'missing' }] }, inputs))
      .toEqual([{ message: 'step "flow/z", input "text": missing', input: undefined }]);
  });

  it('keeps unstructured errors together without guessing ports from prose', () => {
    const message = 'input "text": supply text\ninput "data.count": needs number';
    for (const error of [message, new Error(message), { message, problems: [] }]) {
      expect(runMessages(error, ['text', 'data'])).toEqual([{ message }]);
      expect(isPartInputError(error, ['text', 'data'])).toBe(false);
    }
    expect(runMessages('', ['text'])).toEqual([]);
    expect(formatPartError('step "(inline)/z", input "text": missing')).toBe('step "z", input "text": missing');
    expect(formatPartError('(inline): cycle detected')).toBe('Workflow: cycle detected');
  });
  it('formats waiting, finished and active durations from recorded times', () => {
    expect(duration(waiting)).toBe('—');
    const run = { ...waiting, started: '2026-01-01T00:00:00Z' };
    expect(duration({ ...run, finished: run.started })).toBe('<1 ms');
    expect(duration({ ...run, finished: '2026-01-01T00:00:00.012Z' })).toBe('12 ms');
    expect(duration({ ...run, finished: '2026-01-01T00:00:01.234Z' })).toBe('1.2 s');
    expect(duration(run, Date.parse(run.started) + 2000)).toBe('2.0 s');
  });
  it('copies text plainly and clips only the displayed text', () => {
    expect(copyText('hi')).toBe('hi');
    expect(copyText({ a: [false, 2] })).toBe(JSON.stringify({ a: [false, 2] }, null, 2));
    expect(copyText(null)).toBe('null');
    expect(textPreview('hi')).toBe('hi');
    expect(textPreview('x'.repeat(401))).toHaveLength(400);
    expect(textPreview(Array.from({ length: 9 }, (_, i) => String(i)).join('\n'))).toBe('0\n1\n2\n3\n4\n5\n6\n7');
  });
  it('uses existing output paths, including list items, and refuses dotted keys', () => {
    for (const path of [['a', 'json'], ['a', 'json', 'user', 'name'], ['a', 'json', 'items', 0]]) expect(canReference(path)).toBe(true);
    for (const path of [[], ['a'], ['a', 'json', 'a.b'], ['a.b', 'text']]) expect(canReference(path)).toBe(false);
    expect(connect(tiny, ['a', 'json', 'user', 'name'], ['steps', 'b', 'in', 'text']).steps?.b.in?.text).toBe('=a.json.user.name');
  });
  it('filters runs without changing the backend order', () => {
    const runs = [{ ...waiting, node: 'words', state: 'done' }, { ...waiting, state: 'done' }, waiting];
    expect(filterRuns(runs, '', '')).toEqual(runs);
    expect(filterRuns(runs, 'tiny', '')).toEqual(runs.slice(1));
    expect(filterRuns(runs, 'tiny', 'done')).toEqual([runs[1]]);
    expect(filterRuns(runs, '', 'failed')).toEqual([]);
    const triggered = [{ ...runs[0], trigger: 'clock' }, { ...runs[1], trigger: 'clock' }, runs[2]];
    expect(filterRuns(triggered, '', '', 'clock')).toEqual(triggered.slice(0, 2));
    expect(filterRuns(triggered, 'tiny', 'done', 'clock')).toEqual([triggered[1]]);
    expect(filterRuns(triggered, '', '', 'missing')).toEqual([]);
  });
});

describe('run history', () => {
  const now = new Date(2026, 11, 26, 0, 15);
  const today = new Date(2026, 11, 26, 0, 5).toISOString();
  const yesterday = new Date(2026, 11, 25, 23, 59).toISOString();
  const cutoff = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  const old = new Date(cutoff - 1).toISOString();
  const run = (id: string, state: string, fields: Partial<Run> = {}): Run =>
    ({ id, state, node: 'daily', inputs: {}, outputs: {}, ...fields });
  const done = run('done', 'done', { created: today, unsaved: true });
  const failed = run('failed', 'failed', { created: yesterday, started: today, trigger: 'clock' });
  const interrupted = run('partial', 'interrupted', { started: old, step: 'parse' });
  const running = run('live', 'running', { created: old, unsaved: true, node: 'other' });
  const waiting = run('queued', 'waiting', { trigger: 'clock', created: old, step: 'read' });
  const runs = [done, failed, interrupted, running, waiting];

  it('matches the grouped state counts while retaining exact filters and backend order', () => {
    expect(runCounts(runs)).toEqual({ all: 5, active: 2, failed: 2, done: 1 });
    expect(runCounts([])).toEqual({ all: 0, active: 0, failed: 0, done: 0 });
    expect(filterRuns(runs, '', 'active')).toEqual([running, waiting]);
    expect(filterRuns(runs, '', 'failed')).toEqual([failed, interrupted]);
    expect(filterRuns(runs, 'daily', 'failed', 'clock')).toEqual([failed]);
    expect(filterRuns(runs, 'daily', 'active', 'clock')).toEqual([waiting]);
    for (const row of [done, interrupted, running, waiting]) expect(filterRuns(runs, '', row.state)).toEqual([row]);
    expect(runs.filter(isTerminalRun)).toEqual([done, failed, interrupted]);
    expect(runs.filter(isPendingTriggerRun)).toEqual([waiting]);
    expect(isPendingTriggerRun({ ...waiting, started: today })).toBe(false);
    expect(isPendingTriggerRun({ ...waiting, trigger: '' })).toBe(false);
  });

  it('pins active runs and groups by local creation date with a start-time fallback', () => {
    const missing = run('no-date', 'done'), started = run('started', 'done', { started: yesterday });
    expect(groupRunsByDate([done, failed, started, interrupted, running, waiting, missing], now)).toEqual([
      { key: 'active', label: 'Active', runs: [running, waiting] },
      { key: 'today', label: 'Today', runs: [done] },
      { key: 'yesterday', label: 'Yesterday', runs: [failed, started] },
      { key: 'earlier', label: 'Earlier', collapsed: true, runs: [interrupted, missing] },
    ]);
    expect(groupRunsByDate([done], now)).toEqual([{ key: 'today', label: 'Today', runs: [done] }]);
    expect(groupRunsByDate([], now)).toEqual([]);
  });

  it('keeps workflow groups in latest-run order with the unsaved group last', () => {
    const draft = run('draft', 'running', { node: 'Unsaved workflow', unsaved: true });
    const oldDraft = { ...draft, id: 'old', state: 'done' };
    expect(groupRunsByWorkflow([draft, failed, running, interrupted, oldDraft])).toEqual([
      { key: 'daily', label: 'daily', latestState: 'failed', runs: [failed, interrupted] },
      { key: 'other', label: 'other', latestState: 'running', runs: [running] },
      { key: 'Unsaved workflow', label: 'Unsaved workflow', latestState: 'running', runs: [draft, oldDraft] },
    ]);
    expect(groupRunsByWorkflow([])).toEqual([]);
  });

  it('cleans up only identified terminal runs, using a strict seven-day cutoff', () => {
    const rows = [...runs, run('exact', 'done', { created: new Date(cutoff).toISOString(), started: old }),
      run('older', 'failed', { created: old }), run('no-date', 'done'), run('invalid', 'done', { created: 'invalid' }),
      run('unknown', 'other', { unsaved: true, created: old }), run('', 'done', { unsaved: true, created: old }),
      { ...interrupted, id: undefined }];
    expect(cleanupRunIds(rows, 'unsaved', [], now)).toEqual(['done', 'partial']);
    expect(cleanupRunIds(rows, 'older7d', [], now)).toEqual(['partial', 'older']);
    expect(cleanupRunIds(rows, 'filtered', [waiting, failed, running, ...rows.slice(-3)], now)).toEqual(['failed']);
    expect(cleanupRunIds(rows, 'filtered', [], now)).toEqual([]);
  });

  it('formats local times across midnight and year boundaries', () => {
    expect(shortRunTime(today, now)).toBe('00:05');
    expect(shortRunTime(yesterday, now)).toBe('Yesterday 23:59');
    expect(shortRunTime(new Date(2026, 11, 20).toISOString(), now)).toBe('Dec 20');
    expect(shortRunTime(new Date(2025, 0, 3).toISOString(), now)).toBe('2025-01-03');
    expect(shortRunTime(new Date(2025, 11, 31, 8, 4).toISOString(), new Date(2026, 0, 1))).toBe('Yesterday 08:04');
    expect(shortRunTime(undefined, now)).toBe('');
    expect(shortRunTime('invalid', now)).toBe('');
  });

  it('keeps damaged records visible and removable even without a valid timestamp', () => {
    const broken = run('bad', 'corrupt', { node: '', created: today, inputs: null, outputs: null });
    const missing = run('missing', 'corrupt', { node: '' });
    const invalid = run('invalid', 'corrupt', { node: '', created: 'invalid' });
    const rows = [broken, missing, invalid];
    expect(rows.every(isCorruptRun)).toBe(true);
    expect(rows.every(isTerminalRun)).toBe(true);
    expect(runCounts(rows)).toEqual({ all: 3, active: 0, failed: 3, done: 0 });
    for (const state of ['', 'failed']) expect(filterRuns(rows, '', state)).toEqual(rows);
    expect(groupRunsByDate(rows, now)).toEqual([
      { key: 'today', label: 'Today', runs: [broken] },
      { key: 'earlier', label: 'Earlier', runs: [missing, invalid], collapsed: true },
    ]);
    expect(groupRunsByWorkflow(rows)).toEqual([
      { key: 'Corrupt run records', label: 'Corrupt run records', latestState: 'corrupt', runs: rows },
    ]);
    expect(cleanupRunIds(rows, 'filtered', rows)).toEqual(['bad', 'missing', 'invalid']);
    expect(cleanupRunIds(rows, 'unsaved', [])).toEqual([]);
  });
});

it('puts trigger errors first regardless of switch state and omits empty groups', () => {
  const off = { name: 'paused', state: 'off', waiting: 2 };
  const on = { name: 'clock', state: 'on', waiting: 0 };
  const badOn = { ...on, name: 'bad-clock', error: 'missing' };
  const badOff = { ...off, name: 'broken', error: 'invalid' };
  expect(groupTriggers([off, badOn, on, badOff])).toEqual([
    { key: 'error', label: 'Errors', rows: [badOn, badOff] },
    { key: 'on', label: 'On', rows: [on] },
    { key: 'off', label: 'Off', rows: [off] },
  ]);
  expect(groupTriggers([on])).toEqual([{ key: 'on', label: 'On', rows: [on] }]);
  expect(groupTriggers([])).toEqual([]);
});

describe('structured values', () => {
  it('uses first-seen own columns for two or more flat records with missing and file cells', () => {
    const file = { $file: 'sha256:abc', name: 'input.txt', size: 100 };
    const rows = [{ b: 0, a: 'x'.repeat(120), c: false }, { c: null, d: file, e: undefined, ['__proto__']: '' }];
    expect(tableColumns(rows)).toEqual(['b', 'a', 'c', 'd', 'e', '__proto__']);
    expect(tableColumns([{}, { one: 'ok' }])).toEqual(['one']);
    expect(tableColumns([...rows, { seventh: true }])).toBeNull();
    expect(tableColumns([file, file])).toBeNull();
  });

  it('rejects empty, mixed, nested, long and multiline tables', () => {
    for (const value of [null, {}, [], [{ a: 1 }], [{}, {}], [{ a: 1 }, false], [[], []], [{ a: 1 }, null]]) {
      expect(tableColumns(value)).toBeNull();
    }
    for (const cell of [{ child: 1 }, ['x'], 'one\ntwo', 'x'.repeat(121)]) {
      expect(tableColumns([{ a: 1 }, { a: cell }])).toBeNull();
    }
  });

  it('renames and edits special keys in place in the key order without inheriting object properties', () => {
    const original = { first: 1, middle: { value: 2 }, last: 3 };
    const renamed = renameObjectKey(original, 'middle', '__proto__');
    expect(Object.keys(renamed)).toEqual(['first', '__proto__', 'last']);
    expect(Object.getPrototypeOf(renamed)).toBe(Object.prototype);
    expect(renamed.__proto__).toBe(original.middle);
    expect(renameObjectKey(renamed, '__proto__', 'middle')).toEqual(original);
    expect(renameObjectKey(original, 'middle', 'last')).toEqual(original);
    expect(renameObjectKey(original, 'constructor', 'new')).toEqual(original);
    const edited = set(renamed, ['__proto__', 'value'], 4);
    expect(edited.__proto__.value).toBe(4);
    expect(renamed.__proto__.value).toBe(2);
    expect(Object.getPrototypeOf(edited)).toBe(Object.prototype);
    expect(set(edited, ['__proto__'], undefined)).toEqual({ first: 1, last: 3 });
    const added = set({}, ['__proto__'], (old: any) => old ?? 'new');
    expect(Object.hasOwn(added, '__proto__')).toBe(true);
    expect(added.__proto__).toBe('new');
  });

  it('escapes literal fallback data recursively while keeping files and special keys intact', () => {
    const file = { $file: 'sha256:abc', name: '=name' };
    const data = { ['__proto__']: '=a.text', rows: [file, '==', { use: { outputs: { x: '=data' } } }, null, false, 0, 'abc'] };
    const escaped = escapeLiteralFallback(data);
    expect(escaped).toEqual({ ['__proto__']: '==a.text', rows: [file, '===', { use: { outputs: { x: '==data' } } }, null, false, 0, 'abc'] });
    expect(escaped.rows[0]).toBe(file);
    expect(Object.getPrototypeOf(escaped)).toBe(Object.prototype);
    expect(data.__proto__).toBe('=a.text');
  });

  it('escapes sibling defaults only once when wiring an open object', () => {
    const workflow = { steps: { sink: { use: 'show' } } };
    const path = ['steps', 'sink', 'in', 'data'];
    const port = { type: 'object', kind: 'object', default: { keep: '=a.text', rows: [{ note: '==literal' }] } };
    const first = connectAt(workflow, ['src', 'out'], [...path, 'first'], port);
    const second = connectAt(first, ['src', 'next'], [...path, 'second'], port);
    expect(valueAt(second, path)).toEqual({ keep: '==a.text', rows: [{ note: '===literal' }], first: '=src.out', second: '=src.next' });
    expect(port.default).toEqual({ keep: '=a.text', rows: [{ note: '==literal' }] });
  });

  it('escapes list item defaults once when wiring a sibling field', () => {
    const rows = [{ label: '=a.text', limit: 1 }];
    const port = { type: 'list of object', kind: 'list', default: rows,
      item: { type: 'object', kind: 'object', fields: { label: 'text', limit: 'number' } } };
    expect(escapeLiteralFallback(rows, port)).toEqual([{ label: '==a.text', limit: 1 }]);
    const path = ['steps', 'sink', 'in', 'rows'];
    const wired = connectAt({ steps: { sink: { use: 'show' } } }, ['src', 'count'], [...path, '0', 'limit'], port);
    expect(valueAt(wired, path)).toEqual([{ label: '==a.text', limit: '=src.count' }]);
    expect(rows).toEqual([{ label: '=a.text', limit: 1 }]);
  });

  it('escapes default captures inside typed lists while preserving boxed workflow expressions', () => {
    const fn = { use: { outputs: { text: '=inputs.item' } }, in: { item: '=a.text' } };
    const node = { type: 'node', kind: 'node' };
    const port = { type: 'list of object', kind: 'list', item: { type: 'object', kind: 'object', fields: { fn: node } } };
    const escaped = escapeLiteralFallback([{ fn, data: fn }], port);
    expect(escaped[0].fn).toEqual({ use: fn.use, in: { item: '==a.text' } });
    expect(escaped[0].fn.use).toBe(fn.use);
    expect(fn.in.item).toBe('=a.text');
    expect(escaped[0].data).toEqual({ use: { outputs: { text: '==inputs.item' } }, in: { item: '==a.text' } });
    expect(escapeLiteralFallback('=a.fn', node)).toBe('=a.fn');
    const outer = { use: { inputs: { fn: node } }, in: { fn } };
    expect(escapeLiteralFallback(outer, node).in.fn).toEqual(escaped[0].fn);
  });

  it('keeps the inline do workflow intact when wiring over on a named map default', () => {
    const path = ['steps', 'sink', 'in', 'fn'];
    const use = { inputs: { item: 'text' }, outputs: { result: '=inputs.item' } };
    const fallback = { use: 'map', in: { over: ['x'], do: { use } } };
    const port = { type: 'node', kind: 'node', default: fallback };
    const workflow = { steps: { sink: { use: 'show' } } };
    const wired = connectAt(workflow, ['src', 'items'], [...path, 'in', 'over'], port, false, resolveBoxInputs(catalog));
    expect(valueAt(wired, path)).toEqual({ use: 'map', in: { over: '=src.items', do: { use } } });
    expect(use.outputs.result).toBe('=inputs.item');
    expect(fallback.in.over).toEqual(['x']);
  });

  it('resolves checked capture ports through list items, fields and nested boxes', () => {
    const path = ['steps', 'sink', 'in', 'rows'];
    const node = { type: 'node', kind: 'node' };
    const port = { type: 'list of object', kind: 'list', item: { type: 'object', kind: 'object', fields: { fn: node } } };
    const checkedPath = [...path, '0', 'fn', 'in', 'do'];
    const nodes = { [JSON.stringify(checkedPath)]: { inputs: { child: node } } };
    const child = { use: { outputs: { result: '=inputs.item' } }, in: { item: '=literal' } };
    const fn = { use: 'map', in: { over: ['=x'], do: { use: 'checked', in: { child } } } };
    const escaped = escapeLiteralFallback([{ fn }], port, path, resolveBoxInputs(catalog, { ...emptyReport, nodes }));
    expect(escaped[0].fn.in.over).toEqual(['==x']);
    expect(escaped[0].fn.in.do.in.child).toEqual({ use: child.use, in: { item: '==literal' } });
  });

  it('escapes default captures once and leaves explicit box bindings intact when wiring', () => {
    const workflow = { steps: { sink: { use: 'show' } } };
    const path = ['steps', 'sink', 'in', 'fn'];
    const use = { outputs: { result: '=inputs.item' } };
    const port = { type: 'node', kind: 'node', default: { use, in: { label: '=a.text' } } };
    const wired = connectAt(workflow, ['src', 'out'], [...path, 'in', 'item'], port);
    expect(valueAt(wired, path)).toEqual({ use, in: { label: '==a.text', item: '=src.out' } });
    const second = connectAt(wired, ['src', 'next'], [...path, 'in', 'other'], port);
    expect(valueAt(second, path)).toEqual({ use, in: { label: '==a.text', item: '=src.out', other: '=src.next' } });
    const explicit = connectAt(set(workflow, path, port.default), ['src', 'out'], [...path, 'in', 'item'], port);
    expect(valueAt(explicit, path)).toEqual({ use, in: { label: '=a.text', item: '=src.out' } });
    expect(port.default.in).toEqual({ label: '=a.text' });
  });

  it('wires special keys through object defaults and boxed inputs without changing prototypes', () => {
    const workflow = { steps: { sink: { use: 'show' } } };
    const path = ['steps', 'sink', 'in', 'data'];
    const port = { type: 'object', kind: 'object', default: { keep: true } };
    const wired = connectAt(workflow, ['src', 'out'], [...path, '__proto__', 'nested'], port);
    const data = valueAt(wired, path);
    expect(data.keep).toBe(true);
    expect(valueAt(data, ['__proto__', 'nested'])).toBe('=src.out');
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(port.default).toEqual({ keep: true });
    const box = { type: 'node', kind: 'node', default: 'format' };
    const boxed = connectAt(workflow, ['src', 'out'], [...path, 'in', '__proto__'], box);
    expect(valueAt(boxed, path)).toEqual({ use: 'format', in: { ['__proto__']: '=src.out' } });
    expect(Object.getPrototypeOf(valueAt(boxed, [...path, 'in']))).toBe(Object.prototype);
  });
});

describe('portAt', () => {
  const values = { type: 'object', kind: 'object' };
  const node = { type: 'node', kind: 'node' };
  const catalog: Description[] = [
    { name: 'text.template', inputs: { values, template: 'text' } },
    { name: 'retry', inputs: { do: node } },
  ];
  const template = { use: 'text.template', in: { values: { key: '=a.text' }, extra: 1 } };
  const workflow = { steps: { render: template, attempt: { use: 'retry', in: { do: template } } } };
  const top = ['steps', 'render', 'in', 'values'];
  const nested = ['steps', 'attempt', 'in', 'do'];

  it('resolves text.template.values directly and inside retry.do', () => {
    expect(portAt(workflow, top, catalog)).toBe(values);
    expect(portAt(workflow, nested, catalog)).toBe(node);
    expect(portAt(workflow, [...nested, 'in', 'values'], catalog)).toBe(values);
    expect(portAt(workflow, [...nested, 'in', 'extra'], catalog)).toBe('any');
    const shorthand = { steps: { attempt: { use: 'retry', in: { do: 'text.template' } } } };
    expect(portAt(shorthand, [...nested, 'in', 'values'], catalog)).toBe(values);
  });

  it('prefers checked ports at each step and keeps unchecked catalog inputs', () => {
    const rows = { type: 'list of object', kind: 'list', item: { type: 'object', kind: 'object', fields: { options: values } } };
    const descriptions = {
      [JSON.stringify(top.slice(0, 2))]: { inputs: { values: rows } },
      [JSON.stringify(nested)]: { inputs: { values: rows } },
    };
    for (const path of [top, [...nested, 'in', 'values']]) {
      expect(portAt(workflow, path, catalog, descriptions)).toBe(rows);
      for (const index of [0, '0']) expect(portAt(workflow, [...path, index, 'options'], catalog, descriptions)).toBe(values);
      expect(portAt(workflow, [...path, 'bad', 'options'], catalog, descriptions)).toBeUndefined();
    }
    expect(portAt(workflow, [...nested, 'in', 'template'], catalog, descriptions)).toBe('text');
  });

  it('follows declared fields and list items into defaulted inline boxes', () => {
    const item = { type: 'object', kind: 'object', fields: { fn: { ...node, default: { use: { inputs: { values } } } } } };
    const nodes = [{ name: 'batch', inputs: { rows: { type: 'list of object', kind: 'list', item } } }];
    const path = ['steps', 'b', 'in', 'rows', '0', 'fn', 'in', 'values'];
    expect(portAt({ steps: { b: { use: 'batch' } } }, path, nodes)).toBe(values);
  });

  it('retains outer defaults when wiring an undeclared key by reverse drag', () => {
    const nodes: Description[] = [
      { name: 'src', outputs: { text: 'text' } },
      { name: 'text.template', inputs: { values: { ...values, default: { keep: '=a.text' } } } },
    ];
    const flow = { steps: { render: { use: 'text.template' } } };
    const path = [...top, 'key'];
    expect(portAt(flow, path, nodes)).toBeUndefined();
    const result = extend(flow, 'src', { x: 0, y: 0 }, { type: 'target', path }, nodes);
    expect(valueAt(result.tries[0].workflow, top)).toEqual({ keep: '==a.text', key: '=src.text' });
  });

  it('stops at missing or inherited keys, invalid box paths and undeclared JSON children', () => {
    for (const path of [[], ['outputs', 'result'], ['steps', 'render', 'in'], ['steps', 'missing', 'in', 'values'],
      ['steps', 'render', 'in', 'constructor'], [...nested, 'in'], [...nested, 'values'], [...nested, 'in', 'missing'],
      [...top, 'key'], [...top, 'key', 'in', 'values']]) {
      expect(portAt(workflow, path, catalog)).toBeUndefined();
    }
  });
});

describe('canvas building', () => {
  const list = { type: 'list of text', kind: 'list', item: 'text' };

  it('splices both legs together for every input and output pair while retaining deep sources', () => {
    const flow = { ...tiny, steps: { ...tiny.steps, b: { use: 'text.upper', in: { text: '=a.out.sub' } } } };
    const checked = { ...report, references: [{ ...refs[1], from: ['a', 'out', 'sub'] }] };
    const nodes = [{ name: 'format', inputs: { body: 'text', parts: list }, outputs: { raw: 'text', clean: 'text' } }];
    const position = { x: 120, y: 80 }, path = refs[1].path;
    const { workflow, name, tries } = splice(flow, handle(path), 'format', position, nodes, checked)!;
    expect(name).toBe('format');
    expect(workflow.steps?.format).toEqual({ use: name });
    expect(workflow.view?.positions[handle(['steps', name])]).toEqual(position);
    expect(tries.map(t => t.port)).toEqual([
      'body → raw', 'body → clean', 'parts → raw', 'parts → clean', 'parts → raw', 'parts → clean',
    ]);
    expect(tries[0].paths).toEqual([['steps', name, 'in', 'body'], path]);
    expect(tries[0].workflow.steps?.format.in).toEqual({ body: '=a.out.sub' });
    expect(tries[0].workflow.steps?.b.in).toEqual({ text: '=format.raw' });
    expect(tries[2].workflow.steps?.format.in).toEqual({ parts: '=a.out.sub' });
    expect(tries[5].paths).toEqual([['steps', name, 'in', 'parts', '0'], path]);
    expect(tries[5].workflow.steps?.format.in).toEqual({ parts: ['=a.out.sub'] });
    expect(tries[5].workflow.steps?.b.in).toEqual({ text: '=format.clean' });
    expect(workflow.steps?.b).toEqual(flow.steps.b);
    expect(flow.steps.b.in.text).toBe('=a.out.sub');
  });

  it('keeps nested destination defaults and supports output edges while rejecting ordering or missing edges', () => {
    const path = ['steps', 'b', 'in', 'items', '0', 'name'];
    const items = { type: 'list of object', kind: 'list', item: { type: 'object', kind: 'object' },
      default: [{ name: '=a.text', note: 'keep' }, { name: 'other' }] };
    const checked = { ...report, references: [{ ...refs[1], path }], nodes: { '["steps","b"]': { inputs: { items } } } };
    const flow = { steps: { ...tiny.steps, b: { use: 'sink' } } };
    const result = splice(flow, handle(path), 'text.upper', undefined, catalog, checked)!;
    expect(result.tries[0].workflow.steps?.b.in?.items).toEqual([{ name: '=upper.text', note: 'keep' }, { name: 'other' }]);
    expect(items.default[0].name).toBe('=a.text');
    const output = splice(tiny, handle(refs[2].path), 'text.upper', undefined, catalog, report)!;
    expect(output.tries[0].workflow.outputs).toEqual({ text: '=upper.text' });
    expect(splice(tiny, handle(['steps', 'b', 'after', 0]), 'text.upper', undefined, catalog, report)).toBeNull();
    expect(splice(tiny, handle(refs[1].path), 'text.upper', undefined, catalog)).toBeNull();
    const malformed = { ...report, references: [{ ...refs[1], from: ['a'] }] };
    expect(splice(tiny, handle(refs[1].path), 'text.upper', undefined, catalog, malformed)).toBeNull();
  });

  it('offers required drops first and separates whole lists from appends without replacing occupied inputs', () => {
    const values = { explicit: ['one', '=a.text'], linked: '=a.list', filled: false, empty: '' };
    const flow = { steps: { sink: { use: 'sink', in: values } } };
    const nodes = [{ name: 'sink', inputs: {
      optional: { type: 'text', optional: true }, direct: 'text', items: list, explicit: list, linked: list, defaults: 'any',
    } }];
    const defaults = { ...list, default: ['keep'] };
    const checked = { ...emptyReport, nodes: { '["steps","sink"]': { inputs: { defaults } } } };
    const options = cardDropOptions(flow, ['a', 'out', 'sub'], 'sink', nodes, checked);
    expect(options.map(o => o.label)).toEqual([
      'explicit · append item 3', 'direct', 'items', 'items (list item)', 'optional', 'defaults', 'defaults · append item 2',
    ]);
    const base = ['steps', 'sink', 'in'];
    expect(options[0]).toMatchObject({ target: [...base, 'explicit', '2'], append: true, wrapList: false, type: 'text' });
    expect(options[0].workflow.steps?.sink.in).toEqual({ ...values, explicit: ['one', '=a.text', '=a.out.sub'] });
    expect(options[2]).toMatchObject({ port: 'items', target: [...base, 'items'], type: 'list of text' });
    expect(options[2].workflow.steps?.sink.in?.items).toBe('=a.out.sub');
    expect(options[3]).toMatchObject({ target: [...base, 'items', '0'], append: true, wrapList: true });
    expect(options[3].workflow.steps?.sink.in?.items).toEqual(['=a.out.sub']);
    expect(options[6]).toMatchObject({ target: [...base, 'defaults', '1'], append: true, wrapList: false });
    expect(options[6].workflow.steps?.sink.in?.defaults).toEqual(['keep', '=a.out.sub']);
    expect(values.explicit).toEqual(['one', '=a.text']);
    expect(defaults.default).toEqual(['keep']);
  });

  it('rejects card drops that close a dependency cycle through ordering or data edges', () => {
    const flow = { steps: { a: { use: 'text.upper' }, b: { use: 'text.upper', after: ['a'] } } };
    expect(cardDropOptions(flow, ['b', 'text'], 'a', catalog)).toEqual([]);
    expect(cardDropOptions(flow, ['b'], 'a', catalog)).toEqual([]);
    expect(cardDropOptions(flow, ['a', 'text'], 'a', catalog)).toEqual([]);
    expect(cardDropOptions(flow, ['inputs', 'text'], 'a', catalog)).toHaveLength(1);
    const data = { steps: { ...flow.steps, b: { use: 'text.upper', in: { text: '=a.text' } }, c: { use: 'text.upper', after: ['b'] } } };
    expect(cardDropOptions(data, ['c', 'text'], 'a', catalog, report)).toEqual([]);
  });

  it('offers only ordering for step sources and nothing for a missing destination', () => {
    const target = ['steps', 'b', 'after'];
    expect(cardDropOptions(tiny, ['other'], 'b', catalog)).toEqual([{
      port: 'after', label: 'after', target, type: 'after', workflow: set(tiny, target, ['a', 'other']),
    }]);
    expect(cardDropOptions(tiny, ['a'], 'missing', catalog)).toEqual([]);
  });

  it('groups readable broken root workflows with other workflows', () => {
    const broken = { name: 'broken', version: 'v1', problem: 'broken.flow: invalid' };
    const unreadable = { name: 'bad', problem: 'bad.node: invalid' };
    const plugin = { name: 'tools.demo', workflow: tiny };
    expect(groups([unreadable, broken, plugin], '')).toEqual([
      ['Your workflows', [broken, plugin]], ['Other nodes', [unreadable]],
    ]);
  });

  it('groups workflows first, flow control second, and searches every group', () => {
    const nodes: Description[] = [
      ...catalog,
      { name: 'agent', inputs: { tools: { type: 'list of node(any) gives any', kind: 'list', item: { type: 'node(any) gives any', kind: 'node' } } } },
      { name: 'flow.control', inputs: { do: { type: 'node() gives any', kind: 'node' } } },
      { name: 'words', doc: 'Reading', workflow: tiny },
      { name: 'tool', doc: 'Reading' },
    ];
    expect(groups(nodes, '').map(([group]) => group)).toEqual(['Your workflows', 'Flow control', 'flow', 'Other nodes', 'text']);
    expect(groups(nodes, '').find(([group]) => group === 'Flow control')?.[1].map(node => node.name)).toEqual(['map', 'agent']);
    expect(groups(nodes, '   ').map(([group]) => group)).toEqual(['Your workflows', 'Flow control', 'flow', 'Other nodes', 'text']);
    expect(groups(nodes, 'READ').flatMap(([, nodes]) => nodes.map(node => node.name))).toEqual(['words', 'tool']);
    expect(groups(nodes, 'missing')).toEqual([]);
  });
  it('ranks exact, prefix, and substring name matches above description-only matches', () => {
    const nodes: Description[] = [
      { name: 'greeting', doc: 'Uses upper text', workflow: tiny },
      { name: 'map_words', doc: 'Map upper over words', workflow: tiny },
      { name: 'retry_text', doc: 'Retry upper calls' },
      { name: 'text.to_upper', doc: 'Substring match' },
      { name: 'text.uppercase', doc: 'Suffix prefix match' },
      { name: 'upper_case', doc: 'Prefix match', workflow: tiny },
      { name: 'text.upper', doc: 'Exact suffix match' },
      { name: 'upper', doc: 'Exact name match', workflow: tiny },
    ];
    const result = groups(nodes, 'upper');
    expect(result.map(([label]) => label)).toEqual(['Name matches', 'Description matches']);
    expect(result.flatMap(([, items]) => items.map(item => item.name))).toEqual([
      'upper', 'text.upper', 'upper_case', 'text.uppercase', 'text.to_upper',
      'greeting', 'map_words', 'retry_text',
    ]);
  });
  it('formats root checker step labels without internal (inline) markers', () => {
    expect(stepLabel('(inline)')).toBe('Workflow');
    expect(stepLabel('(inline)/fetch')).toBe('fetch');
    expect(stepLabel('(inline)/map/do')).toBe('map/do');
    expect(stepLabel('fetch', '(inline)')).toBe('fetch');
    expect(stepLabel('myflow', 'myflow')).toBe('Workflow');
    expect(stepLabel('myflow/fetch', 'myflow')).toBe('fetch');
  });
  it('exposes object sub-fields and routes nested edges to matching sub-field handles', () => {
    const bodyPort = { type: 'object{title: text, count: number}', kind: 'object', fields: { title: { type: 'text', kind: 'text' }, count: { type: 'number', kind: 'number' } } };
    expect(objectFields(bodyPort).map(([name]) => name)).toEqual(['title', 'count']);
    expect(objectFields('object{title: text}')).toEqual([]);
    expect(objectFields({ type: 'object', kind: 'object' })).toEqual([]);
    const statePort = { type: 'object{draft: text}', kind: 'object', fields: { draft: { type: 'text', kind: 'text' } } };
    const flow: Workflow = {
      inputs: { state: 'object{draft: text}' },
      steps: {
        resp: { use: 'fetch' },
        use: { use: 'text.upper', in: { text: '=resp.body.title', other: '=resp.body.unknown', from_in: '=inputs.state.draft' } },
      },
      outputs: {},
    };
    const checked = {
      ...emptyReport,
      nodes: {
        null: { inputs: { state: statePort } },
        [JSON.stringify(['steps', 'resp'])]: { outputs: { body: bodyPort } },
      },
      references: [
        { step: '(inline)/use', input: 'text', from: ['resp', 'body', 'title'], path: ['steps', 'use', 'in', 'text'] },
        { step: '(inline)/use', input: 'other', from: ['resp', 'body', 'unknown'], path: ['steps', 'use', 'in', 'other'] },
        { step: '(inline)/use', input: 'from_in', from: ['inputs', 'state', 'draft'], path: ['steps', 'use', 'in', 'from_in'] },
      ],
    };
    const result = graph(flow, [], undefined, checked);
    const titleEdge = result.edges.find(edge => edge.id === handle(['steps', 'use', 'in', 'text']))!;
    const fallbackEdge = result.edges.find(edge => edge.id === handle(['steps', 'use', 'in', 'other']))!;
    const inputSubEdge = result.edges.find(edge => edge.id === handle(['steps', 'use', 'in', 'from_in']))!;
    expect(parseHandle(titleEdge.sourceHandle)).toEqual(['resp', 'body', 'title']);
    expect(titleEdge.style['--type-color']).toBe('var(--type-text, var(--type-any))');
    expect(parseHandle(fallbackEdge.sourceHandle)).toEqual(['resp', 'body']);
    expect(fallbackEdge.style['--type-color']).toBe('var(--type-object, var(--type-any))');
    expect(parseHandle(inputSubEdge.sourceHandle)).toEqual(['inputs', 'state', 'draft']);
    expect(inputSubEdge.style['--type-color']).toBe('var(--type-text, var(--type-any))');
    expect(result.nodes[0].style.height).toBe(26 + 2 + 2 * 24);
    expect(result.nodes[1].style.height).toBe(26 + 2 + 20 + 3 * 24);
  });
  it('computes transitive upstream workflow inputs including after dependencies', () => {
    const flow: Workflow = {
      inputs: { url: 'text', gate_key: 'text', unused: 'text', late: 'text' },
      steps: {
        gate: { use: 'check', in: { key: '=inputs.gate_key' } },
        fetch: { use: 'http.get', in: { url: '=inputs.url' }, after: ['gate'] },
        parse: { use: 'parse', in: { body: '=fetch.body' } },
        other: { use: 'other', in: { value: '=inputs.late' } },
      },
      outputs: {},
    };
    const checked = {
      ...emptyReport,
      references: [
        { step: '(inline)/gate', input: 'key', from: ['inputs', 'gate_key'], path: ['steps', 'gate', 'in', 'key'] },
        { step: '(inline)/fetch', input: 'url', from: ['inputs', 'url'], path: ['steps', 'fetch', 'in', 'url'] },
        { step: '(inline)/parse', input: 'body', from: ['fetch', 'body'], path: ['steps', 'parse', 'in', 'body'] },
        { step: '(inline)/other', input: 'value', from: ['inputs', 'late'], path: ['steps', 'other', 'in', 'value'] },
      ],
    };
    expect(upstreamSteps(flow, 'parse', checked)).toEqual(new Set(['parse', 'fetch', 'gate']));
    expect(upstreamSteps(flow, 'gate', checked)).toEqual(new Set(['gate']));
    expect(upstreamSteps(flow, 'other', checked)).toEqual(new Set(['other']));
    expect(upstreamSteps(flow, 'missing', checked)).toEqual(new Set());
    expect(upstreamInputs(flow, 'parse', checked)).toEqual(['url', 'gate_key']);
    expect(upstreamInputs(flow, 'gate', checked)).toEqual(['gate_key']);
    expect(upstreamInputs(flow, 'other', checked)).toEqual(['late']);
    const grouped = addBoundaryCard(flow, 'inputs', 'Setup', ['gate_key', 'late']);
    const scope = upstreamScope(grouped.workflow, 'parse', checked);
    expect(scope.steps).toEqual(new Set(['parse', 'fetch', 'gate']));
    expect(scope.inputs).toEqual(['url', 'gate_key']);
    expect(scope.nodeIds).toEqual(new Set([
      handle(['steps', 'parse']), handle(['steps', 'fetch']), handle(['steps', 'gate']), handle(['inputs']), grouped.card.nodeId,
    ]));
    expect(scope.edgeIds).toEqual(new Set([
      ...checked.references.slice(0, 3).map(ref => handle(ref.path)), handle(['steps', 'fetch', 'after', 0]),
    ]));
    expect(upstreamScope(grouped.workflow, 'missing', checked)).toEqual({
      steps: new Set(), inputs: [], nodeIds: new Set(), edgeIds: new Set(),
    });
    expect(upstreamInputs(flow, 'missing', checked)).toEqual([]);
  });
  it('lists crossing inputs, literal inputs, crossing outputs, and leaf outputs for extract', () => {
    const flow: Workflow = {
      inputs: { token: 'secret' },
      steps: {
        get: { use: 'http.get', in: { url: 'https://example.com', token: '=inputs.token', note: '==literal' } },
        text: { use: 'html.to_text', in: { html: '=get.body' } },
        send: { use: 'post', in: { body: '=text.text' } },
      },
      outputs: {},
    };
    const checked: Report = {
      ...emptyReport,
      nodes: {
        [JSON.stringify(['steps', 'get'])]: { outputs: { body: 'text', status: 'number' } },
        [JSON.stringify(['steps', 'text'])]: { outputs: { text: 'text', length: 'number' } },
      },
      references: [
        { step: '(inline)/get', input: 'token', from: ['inputs', 'token'], path: ['steps', 'get', 'in', 'token'] },
        { step: '(inline)/text', input: 'html', from: ['get', 'body'], path: ['steps', 'text', 'in', 'html'] },
        { step: '(inline)/send', input: 'body', from: ['text', 'text'], path: ['steps', 'send', 'in', 'body'] },
      ],
    };
    expect(extractChoices(flow, ['get', 'text'], checked)).toEqual({
      inputs: [
        { step: 'get', port: 'token', label: 'get.token', crossing: true, literal: false },
        { step: 'get', port: 'url', label: 'get.url', crossing: false, literal: true },
        { step: 'get', port: 'note', label: 'get.note', crossing: false, literal: true },
      ],
      outputs: [
        { step: 'text', port: 'text', label: 'text.text', crossing: true, leaf: true },
        { step: 'get', port: 'body', label: 'get.body', crossing: false, leaf: false },
        { step: 'get', port: 'status', label: 'get.status', crossing: false, leaf: false },
        { step: 'text', port: 'length', label: 'text.length', crossing: false, leaf: true },
      ],
    });
    const standalone = extractChoices(flow, ['get'], {
      ...checked,
      references: [checked.references[0]],
    });
    expect(standalone.outputs).toEqual([
      { step: 'get', port: 'body', label: 'get.body', crossing: false, leaf: true },
      { step: 'get', port: 'status', label: 'get.status', crossing: false, leaf: true },
    ]);
    const declaredFlow: Workflow = {
      inputs: {},
      steps: {
        join: { use: 'text.join', in: {} },
        upper: { use: 'text.upper', in: {} },
        req: { use: 'http.request', in: { url: 'https://example.com' } },
      },
      outputs: {},
    };
    const declaredCatalog: Description[] = [
      { name: 'text.join', inputs: { parts: 'list of text', separator: { type: 'text', default: ', ' } }, outputs: { text: 'text' } },
      { name: 'text.upper', inputs: { text: 'text' }, outputs: { text: 'text' } },
      { name: 'http.request', inputs: { url: 'text', body: { type: 'text', optional: true } }, outputs: { result: 'object' } },
    ];
    expect(extractChoices(declaredFlow, ['join', 'upper', 'req'], emptyReport, declaredCatalog).inputs).toEqual([
      { step: 'req', port: 'url', label: 'req.url', crossing: false, literal: true },
      { step: 'join', port: 'parts', label: 'join.parts', crossing: false, literal: false, missing: true },
      { step: 'join', port: 'separator', label: 'join.separator', crossing: false, literal: false, defaultValue: ', ' },
      { step: 'upper', port: 'text', label: 'upper.text', crossing: false, literal: false, missing: true },
    ]);
  });
  it('stores the dropped position and leaves a clicked step to layout', () => {
    const position = { x: 2, y: 3 };
    expect(add(tiny, 'text.upper', position).view?.positions[handle(['steps', 'upper'])]).toEqual(position);
    expect(add(tiny, 'text.upper').view).toBeUndefined();
  });
  it('uses one empty value rule and one accessor for the workflow description', () => {
    for (const [kind, value] of Object.entries({ text: '', number: 0, bool: false, list: [], object: {}, any: null })) {
      expect(emptyValue({ type: kind, kind })).toEqual(value);
    }
    expect(emptyValue({ type: 'number', kind: 'number', default: 2 })).toBe(2);
    expect(emptyValue({ type: 'bool', kind: 'bool', default: false })).toBe(false);
    const root = { inputs: { text: { type: 'text', kind: 'text' } } };
    expect(workflowDescription({ ...emptyReport, nodes: { null: root } })).toBe(root);
  });
  it('finds the first exact exposure of an output or its sub-field', () => {
    const flow = { outputs: { escaped: '==a.reply', text: '=a.reply.text', reply: '=a.reply', alias: '=a.reply' } };
    expect(exposedOutputName(flow, ['a', 'reply'])).toBe('reply');
    expect(exposedOutputName(flow, ['a', 'reply', 'text'])).toBe('text');
    expect(exposedOutputName(flow, ['a', 'reply', 'other'])).toBeUndefined();
    expect(exposedOutputName({}, ['a', 'reply'])).toBeUndefined();
  });

  it('exposes ports using ordinary declarations and references with unique names', () => {
    const asked = expose(tiny, 'inputs', 'a', 'text', { type: 'text', kind: 'text', default: 'hi' });
    expect(asked.inputs?.text2).toEqual({ type: 'text', default: 'hi' });
    expect(asked.steps?.a.in?.text).toBe('=inputs.text2');
    expect(expose(tiny, 'inputs', 'a', 'prefix', { type: 'text', kind: 'text' }).inputs?.prefix).toEqual({ type: 'text' });
    expect(expose(tiny, 'inputs', 'a', 'prefix', { type: 'text', optional: true }).inputs?.prefix).toEqual({ type: 'text' });
    for (const written of ['written', '=b.text', '==literal']) {
      const replaced = expose(set(tiny, ['steps', 'a', 'in', 'text'], written), 'inputs', 'a', 'text', { type: 'text' });
      expect(replaced.inputs?.text2).toEqual({ type: 'text' });
    }
    expect(expose(tiny, 'inputs', 'a', 'text', { type: 'text', default: '=plain default' }).inputs?.text2)
      .toEqual({ type: 'text', default: '=plain default' });
    const given = expose(tiny, 'outputs', 'a', 'text');
    expect(given.outputs?.text2).toBe('=a.text');
    expect(tiny.inputs?.text).toBe('text');
  });
  it('keeps explicit literals as defaults and never turns a wire into a default', () => {
    for (const currentValue of ['hello', '', false, 0, ['x'], { a: 1 }, null]) {
      const asked = expose(tiny, 'inputs', 'a', 'value', { type: 'any', default: 'fallback' }, { currentValue });
      expect(asked.inputs?.value).toEqual({ type: 'any', default: currentValue });
    }
    for (const currentValue of ['=b.text', undefined, ['=a.text', '==literal'], { nested: ['=inputs.text'] }, { use: tiny, in: { key: '=a.text' } }]) {
      const asked = expose(tiny, 'inputs', 'a', 'value', { type: 'text', default: 'fallback' }, { currentValue });
      expect(asked.inputs?.value).toEqual({ type: 'text', default: 'fallback' });
    }
  });
  it('checks use and inputs as ordinary data when exposing data.value and object ports', () => {
    const flow = { steps: { u: { use: 'text.upper' }, v: { use: 'data.value' } } };
    const typed = { type: 'object', kind: 'object', fields: { use: { type: 'object', kind: 'object', fields: { inputs: 'text' } } } };
    for (const port of ['any', 'object', typed]) {
      const ask = (inputs: string) => expose(flow, 'inputs', 'v', 'value', port, { currentValue: { use: { inputs } } }).inputs?.value;
      expect(ask('=u.text')).toEqual({ type: type(port) });
      expect(ask('==literal')).toEqual({ type: type(port), default: { use: { inputs: '=literal' } } });
    }
  });
  it('decodes literal escapes once outside typed inline workflows and never persists captured references', () => {
    const use = { steps: { a: { use: 'text.upper', in: { text: '==unchanged' } } }, outputs: { out: '=a.text' } };
    const node = { kind: 'node', type: 'node() gives text' };
    const port = { kind: 'object', type: 'object', fields: { tools: { kind: 'list', type: 'list', item: node } } };
    const boxPath = ['steps', 'a', 'in', 'value', 'tools', '0'];
    const boxInputs = resolveBoxInputs([], { ...emptyReport, nodes: { [JSON.stringify(boxPath)]: { inputs: { child: node } } } });
    const options = (text: string) => ({ tools: [{ use: 'wrapper', in: { child: { use, in: { text: [text, 1] } } } }] });
    const ask = (currentValue: any) => expose(tiny, 'inputs', 'a', 'value', port, { currentValue, boxInputs }).inputs?.value;
    const currentValue = options('===nested');
    expect(ask(currentValue)).toEqual({ type: 'object', default: options('==nested') });
    expect(ask(options('=b.text'))).toEqual({ type: 'object' });
    expect(currentValue).toEqual(options('===nested'));
    expect(use.steps.a.in.text).toBe('==unchanged');
    expect(expose(tiny, 'inputs', 'a', 'key', 'secret', { currentValue: '==key' }).inputs?.key).toEqual({ type: 'secret', default: '=key' });
  });
  it('exposes a secret inside a box on a chosen card, preserving the box and its other values', () => {
    const model = { use: 'chat', in: { key: 'my_key', temperature: 0 } };
    const flow = addBoundaryCard({ steps: { a: { use: 'agent', in: { model } } } }, 'inputs', 'Secrets');
    const path = ['steps', 'a', 'in', 'model', 'in', 'key'];
    const options = { path, targetPort: { type: 'node', kind: 'node' }, currentValue: model.in.key,
      boxInputs: resolveBoxInputs([{ name: 'chat', inputs: { key: 'secret' } }]), cardId: flow.card.cardId };
    const asked = expose(flow.workflow, 'inputs', 'a', 'key', 'secret', options);
    expect(asked.inputs).toEqual({ key: { type: 'secret', default: 'my_key' } });
    expect(asked.steps?.a.in?.model).toEqual({ use: 'chat', in: { key: '=inputs.key', temperature: 0 } });
    expect(boundaryCards(asked, 'inputs')[1].ports).toEqual(['key']);
    expect(model.in.key).toBe('my_key');
    const shorthand = expose(set(flow.workflow, path.slice(0, 4), 'chat'), 'inputs', 'a', 'key', 'secret', { path });
    expect(shorthand.steps?.a.in?.model).toEqual({ use: 'chat', in: { key: '=inputs.key' } });
  });
  it('names an exposed field after the leaf and places it on a new card at the drop', () => {
    const at = { x: -50, y: 210 };
    const flow = expose(tiny, 'outputs', 'chat', 'reply', undefined, {
      path: ['chat', 'reply', 'text'], newCardPosition: at, newCardTitle: 'Answer',
    });
    expect(flow.outputs).toEqual({ text: '=b.text', text2: '=chat.reply.text' });
    const card = boundaryCards(flow, 'outputs')[1];
    expect(card).toMatchObject({ cardId: 'out2', title: 'Answer', ports: ['text2'] });
    expect(flow.view?.positions[card.nodeId]).toEqual(at);
  });
  it('reorders and removes list values without losing references', () => {
    const list = ['hi', '=a.text', 'yo'];
    expect(move(list, 1, 0)).toEqual(['=a.text', 'hi', 'yo']);
    expect(set(move(list, 1, 0), [1], undefined)).toEqual(['=a.text', 'yo']);
    expect(list).toEqual(['hi', '=a.text', 'yo']);
  });
  it('uses checker markings and words for bad, unchecked, malformed and after connections', () => {
    const problem = { step: '(inline)/b', input: 'text', message: 'needs number, got text; supply a number value or output' };
    const checked = { ...report, problems: [problem], references: [{ ...refs[1], bad: true }] };
    expect(connectionProblem(checked, refs[1].path, '(inline)')).toBe(problem);
    expect(connectionProblem({ ...checked, references: [{ ...refs[1], bad: false, unchecked: true }] }, refs[1].path, '(inline)')).toBeUndefined();
    expect(connectionProblem({ ...checked, references: [] }, refs[1].path, '(inline)')).toBe(problem);
    const after = { ...problem, input: 'after', message: 'dependency makes a cycle' };
    expect(connectionProblem({ ...emptyReport, problems: [after] }, ['steps', 'b', 'after'], '(inline)')).toBe(after);
    const row = { ...refs[1], input: 'text.0', path: [...refs[1].path, '0'], bad: true };
    expect(connectionProblem({ ...checked, references: [row] }, row.path, '(inline)')).toBe(problem);
    const captured = { ...row, step: '(inline)/b/do', input: 'text', path: ['steps', 'b', 'in', 'do', 'in', 'text'] };
    const box = { ...problem, input: 'do', message: 'node signatures differ' };
    expect(connectionProblem({ ...checked, problems: [box], references: [captured] }, captured.path, '(inline)')).toBe(box);
    const namedAfter = { ...refs[1], input: 'after', path: ['steps', 'b', 'in', 'after'] };
    expect(connectionProblem({ ...checked, problems: [after], references: [namedAfter] }, namedAfter.path, '(inline)')).toBeUndefined();
  });
  it('keeps one undo entry per visit or drag, and clears redo after a new edit', () => {
    const initial: History = { present: tiny, past: [], future: [] }, visit = {};
    const first = history(initial, { type: 'edit', value: set(tiny, ['doc'], 'h'), group: visit });
    const typed = history(first, { type: 'edit', value: set(tiny, ['doc'], 'hi'), group: visit });
    expect(typed.past).toEqual([tiny]);
    const moved = history(typed, { type: 'edit', value: set(typed.present, ['view'], { x: 1 }), group: {} });
    expect(moved.past).toHaveLength(2);
    expect(history(moved, { type: 'undo' }).present).toEqual(typed.present);
    expect(history(history(moved, { type: 'undo' }), { type: 'redo' }).present).toEqual(moved.present);
    const undone = history(typed, { type: 'undo' });
    expect(undone.present).toBe(tiny);
    expect(history(undone, { type: 'edit', value: add(tiny, 'text.upper') }).future).toEqual([]);
    expect(history(typed, { type: 'edit', value: typed.present })).toBe(typed);
    expect(history(typed, { type: 'reset', value: tiny })).toEqual(initial);
    const newer = history(typed, { type: 'edit', value: current => set(current, ['outputs', 'other'], 'kept') });
    const field = history(newer, { type: 'edit', value: current => set(current, ['steps', 'a', 'in', 'text'], 'yo') });
    expect(field.present.outputs?.other).toBe('kept');
    expect(field.present.steps?.a.in?.text).toBe('yo');
  });
});

describe('neighbour', () => {
  const nodes = Object.entries({ centre: [0, 0], left: [-200, 0], right: [200, 0], up: [0, -200], down: [0, 200], far: [300, 300] })
    .map(([id, [x, y]]) => ({ id, position: { x, y } }));
  it('selects the first step without a current step, including a stale selection', () => {
    expect(neighbour([], undefined, 'ArrowRight')).toBeUndefined();
    expect(neighbour(nodes, undefined, 'ArrowLeft')).toBe('centre');
    expect(neighbour(nodes, 'gone', 'ArrowDown')).toBe('centre');
  });
  it('takes the nearest step strictly in each direction and stops at the edge', () => {
    for (const direction of ['Left', 'Right', 'Up', 'Down']) expect(neighbour(nodes, 'centre', 'Arrow' + direction)).toBe(direction.toLowerCase());
    expect(neighbour(nodes, 'left', 'ArrowLeft')).toBeUndefined();
    expect(neighbour(nodes, 'up', 'ArrowUp')).toBeUndefined();
  });
  it('uses distance for diagonals, breaks ties in node order and never changes positions', () => {
    const diagonal = [...nodes, { id: 'near', position: { x: 1, y: 2 } }, { id: 'tie', position: { x: 1, y: 2 } }, { id: 'overlap', position: { x: 0, y: 0 } }];
    const before = structuredClone(diagonal);
    expect(neighbour(diagonal, 'centre', 'ArrowRight')).toBe('near');
    expect(neighbour(diagonal, 'centre', 'ArrowDown')).toBe('near');
    expect(diagonal).toEqual(before);
    expect(neighbour(diagonal.slice(-1), 'overlap', 'ArrowDown')).toBeUndefined();
  });
});

describe('layout', () => {
  const input = handle(['inputs']), output = handle(['outputs']);
  it('shifts subsequent columns horizontally by the widest card and clears stored expanded steps', () => {
    const ids = [input, 'a', 'b', 'c', output], edges = [{ source: 'a', target: 'c' }];
    const closed = layout(ids, edges).positions;
    expect(ids.map(id => closed[id].x)).toEqual([0, 324, 324, 648, 972]);
    const sizes = { a: { width: 320, height: 500 } };
    const expanded = layout(ids, edges, { a: closed.a }, sizes).positions;
    expect(expanded.a).toEqual(closed.a);
    expect(expanded.c).toEqual({ x: 732, y: 0 });
    expect(expanded[output]).toEqual({ x: 1056, y: 0 });
    const moved = layout(ids, edges, { a: { x: 900, y: 0 } }, sizes).positions;
    expect(moved[output]).toEqual({ x: 1308, y: 0 });
  });

  it('puts extra cards by the first consumer or last producer and stacks unused cards at the ends', () => {
    const ask = boundaryCardNodeId('inputs', 'x'), give = boundaryCardNodeId('outputs', 'y');
    const left = boundaryCardNodeId('inputs', 'empty'), right = boundaryCardNodeId('outputs', 'empty');
    const ids = [input, ask, left, 'a', 'b', 'c', give, right, output];
    const edges = [['a', 'b'], ['b', 'c'], [ask, 'c'], [ask, 'b'], ['b', give], ['a', give]].map(([source, target]) => ({ source, target }));
    const { positions, depths } = layout(ids, edges, {}, { [ask]: { height: 500 } });
    expect(ids.map(id => depths[id])).toEqual([0, 1, 0, 1, 2, 3, 3, 4, 4]);
    for (const [a, b] of [[input, left], [ask, 'a'], ['c', give], [right, output]]) {
      expect(positions[a].x).toBe(positions[b].x);
      expect(positions[b].y - positions[a].y).toBeGreaterThanOrEqual(a === ask ? 500 : 96);
    }
    const pinned = { x: 0, y: 0 };
    const moved = layout(ids, edges, { [give]: pinned }).positions;
    expect(moved[give]).toEqual(pinned);
    expect(moved[input].y).toBeGreaterThan(0);
  });
  it('puts boundaries on either side and steps by dependency depth, including disconnected steps', () => {
    const { positions } = layout([input, 'a', 'b', 'c', output], [{ source: 'a', target: 'c' }], {}, { a: { height: 600 } });
    expect(positions[input].x).toBeLessThan(positions.a.x);
    expect(positions.a.x).toBe(positions.b.x);
    expect(positions.b.y).toBeGreaterThanOrEqual(positions.a.y + 600);
    expect(positions.a.x).toBeLessThan(positions.c.x);
    expect(positions.c.x).toBeLessThan(positions[output].x);
    expect(positions[input].y).toBe(positions[output].y);
  });
  it('preserves stored positions and avoids their closed rectangles', () => {
    const pinned = { x: 390, y: 0 };
    const { positions } = layout([input, 'a', 'b', output], [], { a: pinned }, { a: { height: 900 } });
    expect(positions.a).toEqual(pinned);
    expect(positions.b.y).toBeGreaterThanOrEqual(900);
    expect(positions[input].x).toBeLessThan(pinned.x);
    expect(positions[output].x).toBeGreaterThan(pinned.x + 236);
    const { positions: moved } = layout([input, 'a', 'b', output], [], { a: { x: -400, y: 20 } });
    expect(moved[input].x).toBeLessThan(-400);
  });
  it('tidies with one ordinary undoable edit and keeps dependency depths for pinned steps', () => {
    const messy = set(tiny, ['view'], { note: 'kept', positions: { [handle(['steps', 'b'])]: { x: 1, y: 2 } } });
    const state = history({ present: messy, past: [], future: [] }, { type: 'edit', value: current => set(current, ['view', 'positions'], undefined) });
    expect(state.present.view).toEqual({ note: 'kept' });
    expect(state.past).toEqual([messy]);
    expect(history(state, { type: 'undo' }).present).toEqual(messy);
    expect(graph(messy, catalog, undefined, report).nodes[2].style['--depth']).toBe(2);
    expect(graph(state.present, catalog, undefined, report).nodes[2].position.x).toBeGreaterThan(graph(state.present, catalog, undefined, report).nodes[1].position.x);
  });
  it('reveals an expanded card with the smallest pan, aligning oversized cards to the frame', () => {
    const frame = { left: 100, right: 800, top: 200, bottom: 800 };
    expect(reveal({ left: 120, right: 500, top: 220, bottom: 700 }, frame)).toEqual({ x: 0, y: 0 });
    expect(reveal({ left: 500, right: 900, top: 700, bottom: 900 }, frame)).toEqual({ x: -116, y: -116 });
    expect(reveal({ left: 80, right: 380, top: 180, bottom: 680 }, frame)).toEqual({ x: 36, y: 36 });
    expect(reveal({ left: 120, right: 1000, top: 220, bottom: 1000 }, frame)).toEqual({ x: -4, y: -4 });
  });
  it('keeps an empty workflow on one line across the available width and tolerates cycles', () => {
    const { positions } = layout([input, output], [], {}, {}, 1200);
    expect(positions[input]).toEqual({ x: 0, y: 0 });
    expect(positions[output]).toEqual({ x: 964, y: 0 });
    expect(Object.values(layout(['a', 'b'], [{ source: 'a', target: 'b' }, { source: 'b', target: 'a' }]).positions).every(p => Number.isFinite(p.x))).toBe(true);
  });
});

describe('adding a step where you are working', () => {
  const catalog: Description[] = [
    { name: 'text.join', inputs: { parts: 'text', sep: 'text' }, outputs: { text: 'text', count: 'number' } },
    { name: 'generic', inputs: { a: 'text', b: 'text' }, workflow: { outputs: { value: '', other: '' } } },
  ];
  const flow: Workflow = { inputs: { word: 'text' }, steps: { a: { use: 'text.join', in: { list: ['x', 'y'] } } }, outputs: { out: '' } };
  const names = (list: { source: (string | number)[]; target: (string | number)[]; port: string }[]) => list.map(item => [item.source.join('.'), item.target.join('.'), item.port]);

  it('offers the new step\'s inputs after a source, in the order its card shows them', () => {
    expect(names(candidates('join', catalog[0], { type: 'source', path: ['a', 'text'] }))).toEqual([['a.text', 'steps.join.in.parts', 'parts'], ['a.text', 'steps.join.in.sep', 'sep']]);
    expect(names(candidates('join', catalog[0], { type: 'source', path: ['inputs', 'word'] }))[0]).toEqual(['inputs.word', 'steps.join.in.parts', 'parts']);
  });

  it('offers its outputs for the exact target path, including nested paths and saved workflow outputs', () => {
    expect(names(candidates('join', catalog[0], { type: 'target', path: ['steps', 'a', 'in', 'list', 1] }))).toEqual([['join.text', 'steps.a.in.list.1', 'text'], ['join.count', 'steps.a.in.list.1', 'count']]);
    expect(names(candidates('g', catalog[1], { type: 'target', path: ['outputs', 'out'] }))).toEqual([['g.value', 'outputs.out', 'value'], ['g.other', 'outputs.out', 'other']]);
    expect(candidates('none', {}, { type: 'target', path: ['outputs', 'out'] })).toEqual([]);
  });

  it('orders with after in either direction', () => {
    expect(names(candidates('n', catalog[0], { type: 'source', path: ['a'] }))).toEqual([['a', 'steps.n.after', 'after']]);
    expect(names(candidates('n', catalog[0], { type: 'target', path: ['steps', 'a', 'after'] }))).toEqual([['n', 'steps.a.after', 'after']]);
  });

  it('builds one workflow per candidate with exactly one new connection', () => {
    const result = extend(flow, 'generic', { x: 5, y: 6 }, { type: 'source', path: ['inputs', 'word'] }, catalog);
    expect(result.name).toBe('generic');
    expect(result.workflow.steps!.generic).toEqual({ use: 'generic' });
    expect(result.workflow.view!.positions[handle(['steps', 'generic'])]).toEqual({ x: 5, y: 6 });
    expect(result.tries.map(item => item.workflow.steps!.generic)).toEqual([{ use: 'generic', in: { a: '=inputs.word' } }, { use: 'generic', in: { b: '=inputs.word' } }]);
    expect(result.tries.map(item => item.path)).toEqual([['steps', 'generic', 'in', 'a'], ['steps', 'generic', 'in', 'b']]);
    const back = extend({ ...flow, steps: { ...flow.steps, b: { use: 'text.join', after: ['a'] } } }, 'generic', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'b', 'after'] }, catalog);
    expect(back.tries.map(item => item.workflow.steps!.b.after)).toEqual([['a', 'generic']]);
  });

  it('tries the exact fitted sub-field or list binding first in both directions, without duplicate fallbacks', () => {
    const at = { x: 0, y: 0 };
    const nodes = [
      { name: 'openai.chat', outputs: { reply: 'object', text: 'text' } },
      { name: 'text.join', inputs: { title: 'text', parts: { type: 'list of text', kind: 'list', item: 'text' } } },
    ];
    const target = { type: 'target' as const, path: ['steps', 'sink', 'in', 'parts'] };
    const sink = { steps: { sink: { use: 'text.join', in: { parts: [] } } } };
    const recommended = { name: 'openai.chat', doc: '', mode: 'wire', status: 'ready', port: 'reply.text' } as const;
    const reverse = (wrap_list: boolean) => extend(sink, 'openai.chat', at, target, nodes, emptyReport, { ...recommended, wrap_list }).tries;
    expect(reverse(false)[0].workflow.steps!.sink.in!.parts).toBe('=chat.reply.text');
    expect(reverse(true)[0].workflow.steps!.sink.in!.parts).toEqual(['=chat.reply.text']);
    expect(reverse(true)[0].path).toEqual([...target.path, '0']);
    const fallback = extend(sink, 'openai.chat', at, target, nodes).tries;
    expect(fallback.at(-1)!.workflow.steps!.sink.in!.parts).toEqual(['=chat.text']);
    const source = { type: 'source' as const, path: ['inputs', 'word'] };
    const forward = (port: string, wrap_list = false) => extend(flow, 'text.join', at, source, nodes, emptyReport,
      { ...recommended, name: 'text.join', port, wrap_list }).tries;
    expect(forward('parts', true)[0].workflow.steps!.join.in).toEqual({ parts: ['=inputs.word'] });
    expect(forward('parts', true).map(item => item.path.join('.'))).toEqual(['steps.join.in.parts.0', 'steps.join.in.title', 'steps.join.in.parts']);
    expect(forward('options.title')[0].workflow.steps!.join.in).toEqual({ options: { title: '=inputs.word' } });
  });

  it('orders direct, list-item, and optional/defaulted input candidates in four strict tiers with string list indices', () => {
    const listCatalog: Description[] = [
      { name: 'text.upper', inputs: { text: 'text' }, outputs: { text: 'text' } },
      { name: 'text.join', inputs: { parts: { type: 'list of text', kind: 'list', item: 'text' }, separator: { type: 'text', default: '' } }, outputs: { text: 'text' } },
      { name: 'mixed', inputs: { items: { type: 'list of any', kind: 'list', item: 'any' }, title: 'text', tags: { type: 'list of text', kind: 'list', item: 'text', default: [] }, note: { type: 'text', optional: true } }, outputs: { out: 'text' } },
      { name: 'agent', inputs: { tools: { type: 'list of node(any) gives any', kind: 'list', item: { type: 'node(any) gives any', kind: 'node' } }, goal: 'text' }, outputs: { result: 'text' } },
    ];
    const joinTries = candidates('join', listCatalog[1], { type: 'source', path: ['upper', 'text'] });
    expect(names(joinTries)).toEqual([
      ['upper.text', 'steps.join.in.parts', 'parts'],
      ['upper.text', 'steps.join.in.parts.0', 'parts'],
      ['upper.text', 'steps.join.in.separator', 'separator'],
    ]);
    expect(joinTries[1].target).toEqual(['steps', 'join', 'in', 'parts', '0']);
    expect(typeof joinTries[1].target[4]).toBe('string');

    const mixedTries = candidates('m', listCatalog[2], { type: 'source', path: ['upper', 'text'] });
    expect(names(mixedTries)).toEqual([
      ['upper.text', 'steps.m.in.items', 'items'],
      ['upper.text', 'steps.m.in.title', 'title'],
      ['upper.text', 'steps.m.in.items.0', 'items'],
      ['upper.text', 'steps.m.in.tags', 'tags'],
      ['upper.text', 'steps.m.in.note', 'note'],
      ['upper.text', 'steps.m.in.tags.0', 'tags'],
    ]);

    const joined = extend({ steps: { upper: { use: 'text.upper' } } }, 'text.join', { x: 0, y: 0 }, { type: 'source', path: ['upper', 'text'] }, listCatalog);
    expect(joined.tries[0].workflow.steps!.join.in!.parts).toBe('=upper.text');
    expect(joined.tries[1].workflow.steps!.join.in!.parts).toEqual(['=upper.text']);
    expect(Array.isArray(joined.tries[1].workflow.steps!.join.in!.parts)).toBe(true);
    expect(joined.tries[1].port).toBe('parts');

    const agentExt = extend({ steps: { tool: { use: 'text.upper' } } }, 'agent', { x: 0, y: 0 }, { type: 'source', path: ['tool'] }, listCatalog);
    expect(agentExt.tries.map(t => [t.path, t.port])).toEqual([[['steps', 'agent', 'after'], 'after']]);
    const agentData = extend({ steps: { tool: { use: 'text.upper' } } }, 'agent', { x: 0, y: 0 }, { type: 'source', path: ['tool', 'text'] }, listCatalog);
    expect(agentData.tries.find(t => t.path[3] === 'tools' && t.path[4] === '0')?.workflow.steps!.agent.in!.tools).toEqual(['=tool.text']);

    // Reverse drag from unset list input tries direct output first, then wraps as ["=upper.text"].
    const rev = extend({ steps: { join: { use: 'text.join' } } }, 'text.upper', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'join', 'in', 'parts'] }, listCatalog);
    expect(rev.tries.map(t => [t.path, t.workflow.steps!.join.in!.parts])).toEqual([
      [['steps', 'join', 'in', 'parts'], '=upper.text'],
      [['steps', 'join', 'in', 'parts', '0'], ['=upper.text']],
    ]);

    // connect() with explicit wrapList:false never turns object{0: text} into an array.
    const objUnset: Workflow = { steps: { obj: { use: 'take_obj' } } };
    expect(connect(objUnset, ['upper', 'text'], ['steps', 'obj', 'in', 'data', '0']).steps!.obj.in!.data).toEqual({ '0': '=upper.text' });
    const objExisting: Workflow = { steps: { obj: { use: 'take_obj', in: { data: { name: 'a' } } } } };
    expect(connect(objExisting, ['upper', 'text'], ['steps', 'obj', 'in', 'data', '0']).steps!.obj.in!.data).toEqual({ name: 'a', '0': '=upper.text' });

    // Wiring row '0' and row '1' of a list port displaying default: ['a', 'b'] preserves siblings as a real array.
    const defListCatalog: Description[] = [
      { name: 'text.upper', inputs: { text: 'text' }, outputs: { text: 'text' } },
      { name: 'text.join', inputs: { parts: { type: 'list of text', kind: 'list', item: 'text', default: ['a', 'b'] } }, outputs: { text: 'text' } },
    ];
    const row0 = extend({ steps: { join: { use: 'text.join' } } }, 'text.upper', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'join', 'in', 'parts', '0'] }, defListCatalog);
    expect(row0.tries[0].workflow.steps!.join.in!.parts).toEqual(['=upper.text', 'b']);
    expect(Array.isArray(row0.tries[0].workflow.steps!.join.in!.parts)).toBe(true);
    const row1 = extend({ steps: { join: { use: 'text.join' } } }, 'text.upper', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'join', 'in', 'parts', '1'] }, defListCatalog);
    expect(row1.tries[0].workflow.steps!.join.in!.parts).toEqual(['a', '=upper.text']);

    // connectionProblem matches string '0' list-item reference cleanly and rejects missing reference.
    const okReport: Report = { ...emptyReport, references: [{ step: '(inline)/join', input: 'parts.0', from: ['upper', 'text'], path: ['steps', 'join', 'in', 'parts', '0'] }] };
    expect(connectionProblem(okReport, ['steps', 'join', 'in', 'parts', '0'], '(inline)')).toBeUndefined();
    expect(connectionProblem(emptyReport, ['steps', 'join', 'in', 'parts', '0'], '(inline)')).toEqual({
      step: '(inline)',
      input: 'parts',
      message: 'Could not connect to this input.',
    });
  });

  it('groups structured node/list-of-node ports under Flow control and ignores unparsed string signatures (#9)', () => {
    const grouped = groups([
      { name: 'structured', inputs: { fn: { type: 'custom', kind: 'node' } } },
      { name: 'structured_list', inputs: { fns: { type: 'custom', kind: 'list', item: { type: 'custom', kind: 'node' } } } },
      { name: 'unparsed', inputs: { fn: 'node () gives text' } },
      { name: 'plain', inputs: { text: 'text' } },
    ], '');
    expect(grouped.find(([label]) => label === 'Flow control')?.[1].map(n => n.name)).toEqual(['structured', 'structured_list']);
    expect(commandText(['prepare', 0])).toBe('prepare 0');
    expect(commandText(['./my\u00a0server', 'a\u00a0b'])).toBe("'./my\u00a0server' 'a\u00a0b'");
    expect(commandText(['./my\u0085server', 'a\u00a0b'])).toBe("'./my\u0085server' 'a\u00a0b'");
    expect(isBoxPort({ type: 'node () gives text', kind: 'node' })).toBe(true);
    expect(isBoxPort({ type: 'list of node', kind: 'list', item: { type: 'node', kind: 'node' } })).toBe(true);
    expect(isBoxPort('  node () gives text')).toBe(false);
    expect(isBoxPort('text')).toBe(false);
    expect(isListPort({ type: 'list of text', kind: 'list', item: 'text' })).toBe(true);
    expect(isListPort('  list of text')).toBe(false);
  });

  it('preserves nested sibling fields and rows when wiring into defaulted containers via connectAt and extend (#F)', () => {
    const listObjPort: Port = {
      type: 'list of object',
      kind: 'list',
      item: { type: 'object', kind: 'object', fields: { name: 'text', note: 'text' } },
      default: [{ name: 'a', note: 'n1' }, { name: 'b', note: 'n2' }],
    };
    const objDefaultPort: Port = {
      type: 'object',
      kind: 'object',
      fields: { '0': 'text', name: 'text' },
      default: { '0': 'x', name: 'keep' },
    };
    const catalog: Description[] = [
      { name: 'src', outputs: { text: 'text' } },
      { name: 'sink', inputs: { items: listObjPort, data: objDefaultPort } },
    ];
    const wf: Workflow = { steps: { src: { use: 'src' }, sink: { use: 'sink' } } };
    expect(connectAt(wf, ['src', 'text'], ['steps', 'sink', 'in', 'items', '0', 'name'], listObjPort).steps!.sink.in!.items)
      .toEqual([{ name: '=src.text', note: 'n1' }, { name: 'b', note: 'n2' }]);
    const ext = extend({ steps: { sink: { use: 'sink' } } }, 'src', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'sink', 'in', 'items', '0', 'name'] }, catalog);
    expect(Array.isArray(ext.tries[0].workflow.steps!.sink.in!.items)).toBe(true);
    expect(ext.tries[0].workflow.steps!.sink.in!.items).toEqual([{ name: '=src.text', note: 'n1' }, { name: 'b', note: 'n2' }]);
    expect((listObjPort as { default: any[] }).default).toEqual([{ name: 'a', note: 'n1' }, { name: 'b', note: 'n2' }]);
    expect(connectAt(wf, ['src', 'text'], ['steps', 'sink', 'in', 'data', '0'], objDefaultPort).steps!.sink.in!.data)
      .toEqual({ '0': '=src.text', name: 'keep' });
  });

  it('normalizes box shorthand, preserves nested box defaults, creates real arrays for unset defaultless lists, and uses checked report.nodes in extend (#F1/#N1)', () => {
    const listObjPort: Port = {
      type: 'list of object',
      kind: 'list',
      item: { type: 'object', kind: 'object', fields: { name: 'text', note: 'text' } },
      default: [{ name: 'a', note: 'n1' }, { name: 'b', note: 'n2' }],
    };
    const unsetListPort: Port = { type: 'list of text', kind: 'list', item: 'text' };
    const boxPort: Port = { type: 'node () gives text', kind: 'node' };
    const catalog: Description[] = [
      { name: 'src', outputs: { out: 'text' } },
      { name: 'sink', inputs: { data: 'text', items: listObjPort, tags: unsetListPort } },
      { name: 'map', inputs: { do: boxPort } },
    ];
    // F1: shorthand do: 'sink' normalized to { use: 'sink', in: { data: '=src.out' } }.
    const shorthandWf: Workflow = { steps: { src: { use: 'src' }, m: { use: 'map', in: { do: 'sink' } } } };
    expect(connectAt(shorthandWf, ['src', 'out'], ['steps', 'm', 'in', 'do', 'in', 'data'], boxPort, false,
      (_p, use) => (typeof use === 'string' ? catalog.find(n => n.name === use)?.inputs : {}) || {}).steps!.m.in!.do)
      .toEqual({ use: 'sink', in: { data: '=src.out' } });

    // F1: reverse-drag into nested box default list of object preserves sibling row & field.
    const boxWf: Workflow = { steps: { m: { use: 'map', in: { do: { use: 'sink' } } } } };
    const boxExt = extend(boxWf, 'src', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'm', 'in', 'do', 'in', 'items', '0', 'name'] }, catalog);
    expect(boxExt.tries[0].workflow.steps!.m.in!.do).toEqual({
      use: 'sink',
      in: { items: [{ name: '=src.out', note: 'n1' }, { name: 'b', note: 'n2' }] },
    });

    // Advisor 3 #2: unset list without default creates a real array, not {'0': ...}.
    const unsetWf: Workflow = { steps: { src: { use: 'src' }, s: { use: 'sink' } } };
    const arr = connectAt(unsetWf, ['src', 'out'], ['steps', 's', 'in', 'tags', '0'], unsetListPort).steps!.s.in!.tags;
    expect(Array.isArray(arr)).toBe(true);
    expect(arr).toEqual(['=src.out']);

    // N1: inline workflow input without kind gets singleton-list try in extend when report.nodes supplies structured port.
    const inlineWf: Workflow = {
      steps: {
        box: {
          use: { inputs: { items: { type: 'list of text', default: [] } }, steps: {}, outputs: {} },
        },
      },
    };
    const checkedReport: Report = {
      ...emptyReport,
      nodes: {
        [JSON.stringify(['steps', 'box'])]: {
          inputs: { items: { type: 'list of text', kind: 'list', item: 'text', default: [] } },
        },
      },
    };
    const n1Ext = extend(inlineWf, 'src', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'box', 'in', 'items'] }, catalog, checkedReport);
    expect(n1Ext.tries.map(t => [t.path, t.workflow.steps!.box.in!.items])).toEqual([
      [['steps', 'box', 'in', 'items'], '=src.out'],
      [['steps', 'box', 'in', 'items', '0'], ['=src.out']],
    ]);

    // #9: reverse Quick Add onto an unset list port inside both explicit and string-shorthand boxes.
    const explicitBoxList = extend(boxWf, 'src', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'm', 'in', 'do', 'in', 'tags'] }, catalog);
    expect(explicitBoxList.tries.map(t => [t.path, t.workflow.steps!.m.in!.do])).toEqual([
      [['steps', 'm', 'in', 'do', 'in', 'tags'], { use: 'sink', in: { tags: '=src.out' } }],
      [['steps', 'm', 'in', 'do', 'in', 'tags', '0'], { use: 'sink', in: { tags: ['=src.out'] } }],
    ]);
    const shortBoxList = extend(shorthandWf, 'src', { x: 0, y: 0 }, { type: 'target', path: ['steps', 'm', 'in', 'do', 'in', 'tags'] }, catalog);
    expect(shortBoxList.tries.map(t => [t.path, t.workflow.steps!.m.in!.do])).toEqual([
      [['steps', 'm', 'in', 'do', 'in', 'tags'], { use: 'sink', in: { tags: '=src2.out' } }],
      [['steps', 'm', 'in', 'do', 'in', 'tags', '0'], { use: 'sink', in: { tags: ['=src2.out'] } }],
    ]);
  });

  it('maps secret and plugin diagnostics to safe recovery screens', () => {
    expect(diagnosticAction('secret "api_key" is not stored; store it with inode secret set api_key')).toBe('Secrets');
    expect(diagnosticAction('plugin "openai" is listed but not installed; Add the plugin again')).toBe('Plugins');
    expect(diagnosticAction('needs number, got text')).toBeUndefined();
  });

  it('keeps the popup, capped to a small canvas, inside it without moving the insertion point', () => {
    const view = { x: 100, y: 50, zoom: 2 }, inside = (box: ReturnType<typeof place>, width: number, height: number) => box.left >= 0 && box.top >= 0 && box.left + box.width <= width && box.top + box.maxHeight <= height;
    expect(place({ x: 10, y: 20 }, view, 1000, 800)).toEqual({ left: 120, top: 90, width: quick.width, maxHeight: quick.height });
    for (const [at, width, height] of [[{ x: 500, y: 500 }, 1000, 800], [{ x: -200, y: -200 }, 1000, 800], [{ x: 5, y: 5 }, 100, 100], [{ x: 40, y: 40 }, 500, 280]] as const) {
      expect(inside(place(at, view, width, height), width, height)).toBe(true);
    }
    expect(place({ x: 5, y: 5 }, view, 100, 100)).toMatchObject({ left: 0, top: 0, width: 100, maxHeight: 100 });
    expect(place({ x: 500, y: 500 }, view, 1000, 800)).toMatchObject({ left: 1000 - quick.width, top: 800 - quick.height });
  });
});

describe('shortcuts', () => {
  const key = (key: string, rest: Partial<{ code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key, code: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...rest });

  it('uses Control elsewhere and Command on a Mac, and no other modifier', () => {
    expect(shortcut(key('s', { ctrlKey: true }), false, false)).toBe('save');
    expect(shortcut(key('b', { ctrlKey: true }), false, false)).toBe('catalog');
    expect(shortcut(key('b', { metaKey: true }), false, true)).toBe('catalog');
    expect(shortcut(key('s', { metaKey: true }), false, false)).toBeUndefined();
    expect(shortcut(key('s', { metaKey: true }), false, true)).toBe('save');
    expect(shortcut(key('s', { ctrlKey: true }), false, true)).toBeUndefined();
    expect(shortcut(key('s'), false, false)).toBeUndefined();
    expect(shortcut(key('s', { ctrlKey: true, altKey: true }), false, false)).toBeUndefined();
    expect(shortcut(key('F2', { altKey: true }), false, false)).toBeUndefined();
    expect(shortcut(key('Z', { ctrlKey: true, shiftKey: true }), false, false)).toBe('redo');
    expect(shortcut(key('y', { ctrlKey: true }), false, false)).toBe('redo');
    expect(shortcut(key('z', { ctrlKey: true }), false, false)).toBe('undo');
  });

  it('matches the physical key for digits and the typed character for symbols', () => {
    expect(shortcut(key('!', { code: 'Digit1', shiftKey: true }))).toBe('fit');
    expect(shortcut(key('&', { code: 'Digit1', shiftKey: true }))).toBe('fit');
    expect(shortcut(key('1', { code: 'Digit1' }))).toBe('screen');
    expect(shortcut(key('@', { code: 'Digit2', shiftKey: true }))).toBe('fitSelected');
    expect(shortcut(key('?', { shiftKey: true }))).toBe('help');
    expect(shortcut(key('+', { shiftKey: true }))).toBe('zoomIn');
    expect(shortcut(key('='))).toBe('zoomIn');
    expect(shortcut(key('+', { ctrlKey: true }), false, false)).toBeUndefined();
  });

  it('ignores keys while typing apart from save, run and close', () => {
    expect(shortcut(key('Delete'), true)).toBeUndefined();
    expect(shortcut(key('/'), true)).toBeUndefined();
    expect(shortcut(key('a', { ctrlKey: true }), true, false)).toBeUndefined();
    expect(shortcut(key('z', { ctrlKey: true }), true, false)).toBeUndefined();
    expect(['s', 'Enter'].map(name => shortcut(key(name, { ctrlKey: true }), true, false))).toEqual(['save', 'run']);
    expect(shortcut(key('Escape'), true)).toBe('close');
    for (const direction of ['Left', 'Right', 'Up', 'Down']) {
      expect(shortcut(key('Arrow' + direction))).toBe('walk');
      expect(shortcut(key('Arrow' + direction), true)).toBeUndefined();
      expect(shortcut(key('Arrow' + direction, { shiftKey: true }))).toBeUndefined();
    }
    for (const digit of ['1', '2', '3', '4', '5']) {
      expect(shortcut(key(digit, { code: 'Digit' + digit }))).toBe('screen');
      expect(shortcut(key(digit, { code: 'Digit' + digit }), true)).toBeUndefined();
      expect(shortcut(key(digit, { code: 'Digit' + digit, ctrlKey: true }), false, false)).toBeUndefined();
    }
    expect(shortcut(key('6', { code: 'Digit6' }))).toBeUndefined();
    expect(shortcut(key('Delete'))).toBe('delete');
  });

  it('writes keys for the platform, and every shortcut has one home in the table', () => {
    expect(tip('save', undefined, false)).toBe('Save (Ctrl+S)');
    expect(tip('redo', undefined, true)).toBe('Redo (⌘+Shift+Z / ⌘+Y)');
    expect(keysText(shortcuts.find(row => row.id === 'fit')!)).toBe('Shift+1');
    expect(keysText(shortcuts.find(row => row.id === 'walk')!)).toBe('←/→/↑/↓');
    expect(keysText(shortcuts.find(row => row.id === 'screen')!)).toBe('1/2/3/4/5');
    expect(tip('screen', 'Runs', false, 1)).toBe('Runs (2)');
    expect(tip('close')).toBe('Close or go back one step (Escape)');
    expect(new Set(shortcuts.map(row => row.id)).size).toBe(shortcuts.length);
  });

  it('opens help with ? or Mod K, but not in a field, and finds rows by label or key text', () => {
    expect([shortcut(key('?', { shiftKey: true })), shortcut(key('k', { ctrlKey: true }), false, false)]).toEqual(['help', 'help']);
    expect([shortcut(key('?', { shiftKey: true }), true), shortcut(key('k', { ctrlKey: true }), true, false)]).toEqual([undefined, undefined]);
    expect(findShortcuts('')).toEqual(shortcuts);
    expect(findShortcuts(' UNDO ').map(row => row.id)).toEqual(['undo']);
    expect(findShortcuts('ctrl+k', false).map(row => row.id)).toEqual(['help']);
    expect(findShortcuts('⌘+y', true).map(row => row.id)).toEqual(['redo']);
    expect(findShortcuts('nothing like this')).toEqual([]);
  });
});

describe('copy and paste', () => {
  const at = (id: string) => handle(['steps', id]);
  const flow: Workflow = {
    inputs: { word: 'text' },
    steps: {
      source: { use: 'source' },
      a: { use: 'first', in: { data: ['=source.out', '=inputs.word', 'kept'], plain: 'written' }, after: ['source'] },
      b: { use: 'second', in: { value: '=a.value', list: ['=a.value', '=source.out'], box: { use: { steps: { a: { use: 'x', in: { v: '=a.v' } } } }, in: { w: '=a.value' } } }, after: ['a', 'source'] },
    },
    outputs: {},
  };
  const refer = (path: (string | number)[], from: string[]) => ({ step: '(inline)', input: '', path, from });
  const report = { ...emptyReport, references: [
    refer(['steps', 'a', 'in', 'data', 0], ['source', 'out']), refer(['steps', 'a', 'in', 'data', 1], ['inputs', 'word']),
    refer(['steps', 'b', 'in', 'value'], ['a', 'value']), refer(['steps', 'b', 'in', 'list', 0], ['a', 'value']), refer(['steps', 'b', 'in', 'list', 1], ['source', 'out']),
    refer(['steps', 'b', 'in', 'box', 'in', 'w'], ['a', 'value']),
  ] };
  const positions = { [at('source')]: { x: 0, y: 0 }, [at('a')]: { x: 300, y: 100 }, [at('b')]: { x: 500, y: 140 } };

  it('keeps references between the copied steps and drops every other reference', () => {
    const clip = JSON.parse(copy(flow, ['a', 'b'], report, positions));
    expect(clip.steps.a).toEqual({ use: 'first', in: { data: ['kept'], plain: 'written' }, after: [] });
    expect(clip.steps.b.in.value).toBe('=a.value');
    expect(clip.steps.b.in.list).toEqual(['=a.value']);
    expect(clip.steps.b.in.box.in.w).toBe('=a.value');
    expect(clip.steps.b.after).toEqual(['a']);
    expect(clip.view.positions).toEqual({ [at('a')]: { x: 300, y: 100 }, [at('b')]: { x: 500, y: 140 } });
    expect(flow.steps!.a.in!.data).toHaveLength(3);
  });

  const clipReport = { ...emptyReport, references: [
    refer(['steps', 'b', 'in', 'value'], ['a', 'value']), refer(['steps', 'b', 'in', 'list', 0], ['a', 'value']), refer(['steps', 'b', 'in', 'box', 'in', 'w'], ['a', 'value']),
    refer(['steps', 'b', 'in', 'data', 'use', 'label'], ['a', 'value']),
  ] };
  const clip = (...ids: string[]) => clipboard(copy(flow, ids, report, positions))!;

  it('pastes under new names, follows references and after between them, and keeps the layout as a group', () => {
    const both = clipboard(copy(flow, ['a', 'b'], report, positions).replace('"box"', '"data":{"use":{"label":"=a.value"}},"box"'))!;
    const result = paste(flow, both, clipReport, { x: 1000, y: 50 });
    expect(result.names).toEqual(['a2', 'b2']);
    expect(result.workflow.steps!.b2.in!.value).toBe('=a2.value');
    expect(result.workflow.steps!.b2.in!.list).toEqual(['=a2.value']);
    expect(result.workflow.steps!.b2.in!.box.in.w).toBe('=a2.value');
    expect(result.workflow.steps!.b2.in!.data.use.label).toBe('=a2.value');
    expect((result.workflow.steps!.b2.in!.box.use as Workflow).steps!.a.in).toEqual({ v: '=a.v' });
    expect(result.workflow.steps!.b2.after).toEqual(['a2']);
    expect(result.workflow.view!.positions).toEqual({ [at('a2')]: { x: 1000, y: 50 }, [at('b2')]: { x: 1200, y: 90 } });
    expect(Object.keys(result.workflow.steps!)).toEqual(['source', 'a', 'b', 'a2', 'b2']);
  });

  it('offsets the group from the originals without a pointer, and keeps names that are free', () => {
    const result = paste({ ...flow, steps: { source: flow.steps!.source } }, clip('b'), emptyReport);
    expect(result.names).toEqual(['b']);
    expect(result.workflow.view!.positions).toEqual({ [at('b')]: { x: 532, y: 172 } });
  });

  it('places steps without clipboard positions by the layout, and the group under the pointer', () => {
    const plain = clipboard('{"steps": {"x": {"use": "text.upper"}, "y": {"use": "text.upper", "in": {"text": "=x.text"}}}, "view": {"positions": {"nonsense": 5}}}')!;
    const result = paste({}, plain, { ...emptyReport, references: [refer(['steps', 'y', 'in', 'text'], ['x', 'text'])] }, { x: 1000, y: 500 });
    const spots = Object.values(result.workflow.view!.positions) as { x: number; y: number }[];
    expect(Math.min(...spots.map(spot => spot.x))).toBe(1000);
    expect(Math.min(...spots.map(spot => spot.y))).toBe(500);
    expect(new Set(spots.map(spot => spot.x)).size).toBe(2);
  });

  it('leaves other text alone, refuses steps it cannot draw, and passes the rest to the checker', () => {
    expect(clipboard('{"steps": {"x": {"use": "text.upper", "in": {"text": "=source.out"}}}}')!.steps).toEqual({ x: { use: 'text.upper', in: { text: '=source.out' } } });
    for (const text of ['hello', '', 'null', '[]', '{"steps": {}}', '{"steps": 5}', '{"steps": []}']) expect(clipboard(text)).toBeUndefined();
    for (const text of ['{"steps": {"x": 5}}', '{"steps": {"x": null}}', '{"steps": {"x": {"in": {}}}}', '{"steps": {"x": {"use": null}}}']) expect(() => clipboard(text)).toThrow('use');
    expect(clipboard('{"steps": {"x": {"use": "u", "after": "a"}}}')!.steps!.x.after).toBe('a');
    expect(clipboard('{"steps": {"x": {"use": "u"}}, "view": {"positions": {"a": {"x": "bad", "y": 1}, "b": {"x": 1, "y": 2}}}}')!.view!.positions).toEqual({ b: { x: 1, y: 2 } });
  });

  it('keeps a step named __proto__ and follows references to it', () => {
    const target = set({}, ['steps', '__proto__'], { use: 'z' });
    const text = '{"steps": {"__proto__": {"use": "x"}, "b": {"use": "y", "in": {"t": "=__proto__.o"}}}}';
    const result = paste(target, clipboard(text)!, { ...emptyReport, references: [refer(['steps', 'b', 'in', 't'], ['__proto__', 'o'])] });
    expect(result.names).toEqual(['__proto__2', 'b']);
    expect(Object.keys(result.workflow.steps!)).toEqual(['__proto__', '__proto__2', 'b']);
    expect(result.workflow.steps!.b.in!.t).toBe('=__proto__2.o');
  });

  it('is one history edit and undo restores the exact document', () => {
    const before = JSON.stringify(flow);
    const pasted = history({ present: flow, past: [], future: [] }, { type: 'edit', value: paste(flow, clip('a', 'b'), clipReport).workflow });
    expect(pasted.past).toHaveLength(1);
    expect(JSON.stringify(history(pasted, { type: 'undo' }).present)).toBe(before);
    expect(JSON.stringify(flow)).toBe(before);
  });
});
