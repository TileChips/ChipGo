const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function client(folder) {
  if (folder.startsWith('node_modules/')) folder = '.runtime/dsh-runtime/' + folder;
  return fs.readFileSync(path.join(__dirname, '..', folder, 'lib/client.js'), 'utf8');
}

test('the clean tree audit refuses a linked parent of the upstream scope', async t => {
  const {snapshotTree} = await import('../scripts/verify-clean-tree.mjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'clean-harness-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  fs.mkdirSync(path.join(root, 'elsewhere/@deepseek-ai'), {recursive:true});
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'node_modules'), 'junction');
  assert.throws(() => snapshotTree(root), /UPSTREAM_LINK/);
});

test('clean build forbids modified, inserted or removed upstream files', async () => {
  const {verifyTree} = await import('../scripts/verify-clean-tree.mjs');
  for (const after of [{}, {a:'1', b:'2'}, {a:'2'}])
    assert.throws(() => verifyTree({a:'1'}, after), /UPSTREAM_WRITE/);
  assert.doesNotThrow(() => verifyTree({a:'1'}, {a:'1'}));
});

// Exercise the built providers without mounting React or starting a Host.
function clientExports(folder, fields) {
  const source = client(folder).replace('return module.exports;', `return {${fields}};`);
  const load = ({factory}) =>
    factory((name) => (name === 'react/jsx-runtime' ? {jsx: () => null} : {}));
  return vm.runInNewContext(source, {window: {__ModuleLoader__: {load}}});
}

test('the landing hero renders only the ChipGO brand slot with the native layout', () => {
  const source = client('node_modules/@deepseek-ai/dsh-client-ui-conversation');
  const hero = source.match(/function HeroShell\([^]*?\n  }/);
  assert.ok(hero);
  assert.doesNotMatch(source, /function HeroFish\(|HeroShell_module_css_default\.(?:titleGroup|previewBadge)/);
  const element = (type, props) => ({type, ...props});
  const Hero = vm.runInNewContext(hero[0] + '\nHeroShell', {
    react_jsx_runtime: {jsx: element, jsxs: element},
    HeroShell_module_css_default: {root: 'root', stack: 'stack', headline: 'headline', body: 'body'},
  });
  const slots = [];
  const tree = Hero({renderSlot(name) {slots.push(name); return 'ChipGO';}});
  assert.deepEqual(slots, ['conversation.hero.brand.mark']);
  assert.equal(tree.children.className, 'stack');
  assert.equal(tree.children.children[0].children, 'ChipGO');
  assert.equal(tree.children.children[1].className, 'body');
});

test('the session panel keeps activity subscriptions but reserves no space when empty', () => {
  const source = client('node_modules/@deepseek-ai/dsh-client-ui-session-panel');
  assert.doesNotMatch(source, /conversation\.session\.panel\.environment\.row|function ProjectRow\(/);
  assert.match(source, /ctx\.reflect\.provide\("sessionPanelActivities"/);
  const helper = source.match(/function hasPanelContent\([^]*?\n  }/);
  assert.ok(helper);
  const visible = vm.runInNewContext(helper[0] + '\nhasPanelContent');
  const sections = [{id: 'tasks', kind: 'activity'}];
  const items = new Map([['tasks', []]]);
  assert.equal(visible(sections), false);
  assert.equal(visible(sections, items), false);
  items.get('tasks').push({status: 'running'});
  assert.equal(visible(sections, items), true);
  assert.equal(visible([], items), false);
  assert.equal(visible([{id: 'custom', kind: 'section'}]), true);
});

test('switching sessions while the sidebar opens releases once and still reports live errors', async () => {
  const source = client('node_modules/@deepseek-ai/dsh-client-ui-sidebar-right');
  const view = source.match(/var SidebarSessionView = class [^]*?\n  };/);
  assert.ok(view);
  const errors = [];
  const View = vm.runInNewContext(view[0] + '\nSidebarSessionView', {
    console: {error: (_, error) => errors.push(error)},
  });
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let releases = 0;
  const sessions = {
    retain(id) {
      const opening = id === 'first' ? first : second;
      return {
        ready: opening.promise,
        release() {
          releases++;
          opening.reject(new Error('released'));
        },
      };
    },
  };
  const open = (id) => new View(id, sessions, () => {}, () => {});
  const previous = open('first');
  const active = open('second');
  previous.retire();
  previous.dispose();
  const failure = new Error('unavailable');
  second.reject(failure);
  await Promise.allSettled([first.promise, second.promise]);
  assert.equal(releases, 1);
  assert.deepEqual(errors, [failure]);
  active.dispose();
  assert.equal(releases, 2);
});

test('project deletion keeps workspace and access guards, then opens only one dialog', () => {
  const source = client('src/workspace-client');
  const handler = source.match(/const requestWorkspaceDelete = [^]*?\n\s*};/);
  assert.ok(handler, 'workspace client must expose the delete handler');
  const window = new EventTarget();
  const requests = [];
  const fallback = [];
  let allowed = false;
  const request = vm.runInNewContext(handler[0] + '\nrequestWorkspaceDelete', {
    window,
    CustomEvent,
    workspaces: {list: {getSnapshot: () => ({items: [{workspaceId: 'active'}]})}},
    ctx: {
      remoteAccess: {
        source(...args) {
          assert.deepEqual(args, ['workspace', 'active', 'workspace/delete']);
          return {getSnapshot: () => allowed};
        },
      },
    },
    workspaceActionRequest: {set: (action) => fallback.push({...action})},
  });
  window.addEventListener(
    'chipgo-request-project-delete',
    (event) => {
      requests.push({...event.detail});
      event.preventDefault();
    },
    {once: true},
  );

  request('active', '未授权');
  allowed = true;
  request('missing', '已移除');
  assert.deepEqual(requests, []);
  assert.deepEqual(fallback, []);
  request('active', '当前项目');
  assert.deepEqual(requests, [{workspaceId: 'active', title: '当前项目'}]);
  assert.deepEqual(fallback, []);
  request('active', 'Current project');
  assert.deepEqual(fallback, [
    {action: 'delete', workspaceId: 'active', displayTitle: 'Current project'},
  ]);
});

test('plugin mentions search the displayed labels and retain the original package reference', async () => {
  const {createPluginReferenceSource} = clientExports(
    'node_modules/@deepseek-ai/dsh-client-ui-plugin-manager',
    'createPluginReferenceSource',
  );
  const name = '@deepseek-ai/dsh-plugin';
  const meta = {title: {en: 'DeepSeek Harness Agent'}, description: {en: 'Tools for DSH'}};
  const opened = [];
  const provider = createPluginReferenceSource({
    listBundles: async () => [{name, installed: true, meta}],
    resolveText: (text) => text.en,
    openBundle: (id) => opened.push(id),
    t: (key) => key,
  });
  const signal = new AbortController().signal;
  for (const query of ['ChipGO', 'tools for ChipGO', 'DeepSeek Harness', name]) {
    const matches = await provider.candidates(undefined, {query, signal});
    assert.equal(matches.length, 1, query);
    const [candidate] = matches;
    assert.equal(candidate.label, 'ChipGO');
    assert.equal(candidate.description, 'Tools for ChipGO');
    assert.equal(candidate.name, name);
    const {insert} = provider.onPick({candidate});
    provider.openReference(undefined, insert);
    assert.equal(opened.pop(), name);
  }
});

test('preset titles and guides come from ChipGO modes without overwriting custom presets', () => {
  const {modes, defaultPreset, retiredPresets} = require('../../plugins/dsh/agent/src/agent-modes.cjs');
  const presets = clientExports(
    'src/agent-preset-client',
    'presetDisplayText,presetGuide,en,zh',
  );
  const custom = {id: 'custom', name: 'My mode', description: 'Custom description'};
  for (const locale of ['zh', 'en']) {
    const t = (key) => presets[locale][key];
    const standard = presets.presetGuide(defaultPreset, 'system');
    assert.ok(t(standard.name) && t(standard.usage));
    for (const [id, mode] of Object.entries(modes)) {
      const {name, description} = presets.presetDisplayText({id, name: id}, t);
      assert.equal(name, mode[locale][0]);
      assert.equal(description, mode[locale][1]);
      const guide = presets.presetGuide(id, 'system');
      assert.equal(t(guide.usage), mode.usage[locale]);
      assert.equal(presets.presetGuide(id, 'user'), undefined);
    }
    const display = presets.presetDisplayText(custom, t);
    assert.equal(display.name, custom.name);
    assert.equal(display.description, custom.description);
  }
  for (const id of retiredPresets) assert.equal(presets.presetGuide(id, 'system'), undefined);
});
