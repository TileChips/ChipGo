// DSH keeps semantic drafts in origin-scoped storage. The Host can choose a
// different loopback port after an update, so carry its draft field across.
function readConversationDrafts(storage) {
  const drafts = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith('dsh.conversation.')) continue;
    try {
      const {draft} = JSON.parse(storage.getItem(key));
      if (typeof draft === 'string' || (draft && typeof draft.text === 'string')) {
        drafts.push([key, draft]);
      }
    } catch {
      // A corrupt entry must not prevent the other conversations from being saved.
    }
  }
  return drafts;
}

function restoreConversationDrafts(storage, drafts) {
  for (const [key, draft] of drafts) {
    let existing = {};
    try { existing = JSON.parse(storage.getItem(key)) || {}; } catch {}
    storage.setItem(key, JSON.stringify({...existing, draft}));
  }
}

module.exports = {readConversationDrafts, restoreConversationDrafts};
