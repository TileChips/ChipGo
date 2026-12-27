import assert from 'node:assert/strict';
import test from 'node:test';
import {handleReaderKey, readerCommand} from '../src/reader/commands.js';

test('keyboard and API use the same wrap operation and respect IME composition', () => {
  const calls = [];
  const controls = {wrap: (value) => calls.push(value), act: (task) => task()};
  const event = {
    altKey: true,
    key: 'z',
    preventDefault: () => calls.push('prevent'),
    stopPropagation: () => calls.push('stop'),
  };
  handleReaderKey({...event, isComposing: true}, controls);
  handleReaderKey(event, controls);
  readerCommand({action: 'report-wrap', enabled: false}, controls);
  assert.deepEqual(calls, ['prevent', 'stop', undefined, false]);
});

test('reader reports a closed tree and rejects unknown commands', () => {
  const tools = {treeCommands: {current: null}};
  assert.deepEqual(readerCommand({action: 'report-tools', tool: 'tree-state'}, {tools}), {
    rows: [],
    closed: true,
  });
  assert.throws(() => readerCommand({action: 'unknown'}, {}), /Unknown file viewer action/);
});

test('reader navigation bounds selections in either direction before copying', async () => {
  const {readerSelection} = await import('../src/reader/selection.js');
  const ranges = [];
  const {jump, choose} = readerSelection({
    meta: {total: 600},
    anchor: {current: null},
    current: 250,
    setRange: (value) => ranges.push(value),
    setCurrent() {},
    setMatch() {},
    setOverlay() {},
    reveal() {},
  });
  assert.throws(() => jump(1, 121));
  assert.throws(() => jump(600, 601));
  jump(250, 369);
  choose(600, true);
  choose(1, true);
  assert.deepEqual(ranges, [
    [250, 369],
    [250, 369],
    [131, 250],
  ]);
});

test('panel actions require the active page and forward the expected argument shape', async () => {
  const {panelCommand} = await import('../src/commands/panels.js');
  const args = {action: 'environment-run'};
  const environmentActions = {current: (action) => action};
  assert.equal(panelCommand({action: 'unknown'}, {}), null);
  assert.throws(() => panelCommand(args, {tab: 'flow', environmentActions}));
  assert.equal(panelCommand(args, {tab: 'history', environmentActions})(), 'run');
  assert.throws(() => panelCommand({action: 'history-sort'}, {}));
});
