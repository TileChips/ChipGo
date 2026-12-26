// The standalone preview has no DSH shell. Load the real client controls,
// including their bundled chunks and CSS, into this isolated document only.
const modules = new Map([
  ['react', require('react')],
  ['react/jsx-runtime', require('react/jsx-runtime')],
  ['react-dom', require('react-dom')],
  ['@deepseek-ai/dsh-client-store', require('@deepseek-ai/dsh-client-store')],
]);
const chunks = new Map();
if (window.__ModuleLoader__) throw new Error('Standalone preview cannot replace an active DSH loader');
window.__ModuleLoader__ = {
  load(entry) {
    chunks.set(entry.chunk ? './' + entry.chunk : entry.id, entry);
  },
};
try {
  require('@deepseek-ai/dsh-client-ui-primitives/client');
} finally {
  delete window.__ModuleLoader__;
}
function load(id) {
  if (!modules.has(id)) {
    const entry = chunks.get(id);
    if (!entry) throw new Error('Missing preview dependency ' + id);
    modules.set(id, entry.factory(load));
  }
  return modules.get(id);
}

const id = '@deepseek-ai/dsh-client-ui-primitives';
module.exports = load(id);
const style = document.createElement('style');
const context = {
  asset(name) {
    const prefix = 'plugins/' + id + '/assets/';
    if (!name.startsWith(prefix)) throw new Error('Unexpected preview asset ' + name);
    return new URL(name.slice(prefix.length), PREVIEW_PRIMITIVE_ASSETS).href;
  },
};
style.textContent = Object.values(chunks.get(id).meta().stylesheets).map(sheet => sheet.text(context)).join('\n');
document.head.append(style);
