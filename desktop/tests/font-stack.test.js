const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fontStack = require('../src/font-stack.cjs');

const readShellFile = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');
const readWorkbenchFile = name => fs.readFileSync(path.resolve(__dirname, '../../plugins/dsh/workbench', name), 'utf8');
const theme = readWorkbenchFile('src/theme.css');
const normalize = stack => stack.replace(/[\s'"]/g, '');

test('ChipGO uses the same system font stacks in the shell and standalone windows', () => {
  const cjk = theme.match(/--eda-font-cjk:\s*([^;]+);/)?.[1];
  assert.ok(cjk, 'The shell defines its CJK fallbacks');
  const shellStack = property => theme.match(new RegExp(`${property}:\\s*([^;]+);`))?.[1]
    ?.replace('var(--eda-font-cjk)', cjk);
  const sans = {
    shell: shellStack('--dsh-font-family-text-default'),
    startup: readShellFile('startup.html').match(/font-family:\s*([^;]+);/)?.[1],
    layout: readWorkbenchFile('layout-window.css').match(/font:\s*13px\/1\.4\s+([^;]+);/)?.[1],
  };
  for (const [surface, stack] of Object.entries(sans)) {
    assert.ok(stack, `${surface} defines a system font stack`);
    assert.equal(normalize(stack), normalize(fontStack.sans), surface);
  }
  assert.equal(normalize(shellStack('--eda-font-mono')), normalize(fontStack.mono));
  assert.match(theme, /--dsh-font-family-code-default:\s*var\(--eda-font-mono\);/);
});

test('Chinese labels have a 12px floor while compact numeric and Latin tags stay at 11px', () => {
  const chinese = theme.match(/html:root:lang\(zh\)\s*\{([^}]+)\}/)?.[1];
  assert.ok(chinese, 'The shell defines Chinese typography overrides');
  assert.match(chinese, /--eda-type-11:\s*12px;/);
  assert.match(chinese, /--eda-weight-label:\s*500;/);
  assert.match(chinese, /--eda-track-caps:\s*0;/);
  assert.match(chinese, /--eda-track-tight:\s*0;/);
  assert.match(theme, /--eda-type-tag:\s*11px;/);
});
