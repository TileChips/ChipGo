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
