import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compile} from '../build.mjs';

test('community ships the workbench without Desktop-owned UI or global host styles', async () => {
  const [desktop, community] = await Promise.all([compile(), compile({community: true})]);
  for (const marker of [
    'chipgo: appearance settings',
    'chipgo: optical material',
    'eda-client: delete conversation menu',
    'chipgo: mount guided walk-through',
  ]) {
    assert.ok(desktop.includes(marker), marker);
    assert.equal(community.includes(marker), false, marker);
  }
  assert.ok(community.includes('data-chipgo-open-workbench'));
  assert.ok(desktop.includes('data-chipgo-open-workbench'));
  assert.doesNotMatch(community, /\.pI_x6G_frame\s*[,{]|\.hHd-Xa_\w+\{|\.wSkVaW_\w+\{/);
  const manifest = community.split('\n').find((line) => line.startsWith('// sources:'));
  assert.doesNotMatch(
    manifest,
    /client-styles\.js|appearance\.jsx|SettingsPanel|update\.jsx|glass\.css|pico-tutorial/,
  );
  assert.match(manifest, /community-styles\.js/);
  for (const bundle of [desktop, community])
    assert.ok(bundle.includes('data-eda-workbench-status'));
  assert.ok(Buffer.byteLength(community) < Buffer.byteLength(desktop));
});

test('community retains local selectors and leaves host theme variables alone', async () => {
  const {communityCss} = await import('../community-css.mjs');
  const css = communityCss(`
    body { --eda-accent: blue; --dsw-alias-link: red; color: pink; }
    .pI_x6G_frame .eda-btn { padding: 0 }
    .dsh-layout__frame .eda-btn { padding: 0 }
    .eda-panel, dialog {display: grid}
    @media (width < 640px) { .eda-small {padding: 1px} }
  `);
  assert.match(css, /--eda-accent/);
  assert.match(css, /\.eda-panel/);
  assert.match(css, /\.eda-small/);
  assert.doesNotMatch(css, /--dsw|pink|pI_x6G|dsh-layout|dialog/);
});

test('private host classes are confined to the DSH bindings', async () => {
  const {readdirSync, readFileSync} = await import('node:fs');
  const {bindHostSelectors, dshDom} = await import('../src/dsh-dom.mjs');
  const source = new URL('../src/', import.meta.url);
  for (const file of readdirSync(source)) {
    if (file === 'dsh-dom.mjs' || !/\.(?:css|jsx?|mjs)$/.test(file)) continue;
    const raw = readFileSync(new URL(file, source), 'utf8');
    assert.doesNotMatch(raw, /(?:^|[ '"(>,~+])\.[\w-]{6}_[a-zA-Z][\w-]*/m, file);
    if (!file.endsWith('.css')) assert.doesNotMatch(raw, /\.dsh-[\w-]+__/, file);
  }
  assert.equal(bindHostSelectors('.dsh-layout__frame'), dshDom.frame);
  assert.throws(() => bindHostSelectors('.dsh-unknown__frame'), /Unknown DSH/);
});
