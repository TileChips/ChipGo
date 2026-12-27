// Private CSS modules in the pinned DSH clients. Keep their generated names here.
// A family may share a client with other CSS modules.
export const families = {
  'chat': {client: 'chat', prefix: 'EvIC1a'},
  'user-questions': {client: 'user-questions', prefix: 'Mbwy4a'},
  'settings-general': {client: 'settings-general', prefix: 'VOzbGW'},
  'trajectory': {client: 'trajectory', prefix: 'Y0dWHa'},
  'workspace': {client: 'workspace', prefix: 'YDXeBa'},
  'sessions': {client: 'workspace', prefix: 'bhn1Oq'},
  'trajectory-search': {client: 'trajectory', prefix: 'fV0t5q'},
  'sidebar': {client: 'sidebar', prefix: 'hHd-Xa'},
  'layout': {client: 'layout', prefix: 'pI_x6G'},
  'ledger': {client: 'trajectory', prefix: 'qBU-ya'},
  'agent-preset': {client: 'agent-preset', prefix: 'rtSEdW'},
  'composer': {client: 'conversation', prefix: 'uV2eYG'},
  'conversation': {client: 'conversation', prefix: 'wSkVaW'},
  'settings-models': {client: 'settings-models', prefix: 'zGbnIq'},
};

export function bindHostSelectors(text, visit) {
  return text.replace(/\.dsh-([\w-]+?)__([\w-]+)/g, (_, family, local) => {
    const binding = families[family];
    if (!binding?.prefix) throw Error('Unknown DSH selector family: ' + family);
    const name = binding.prefix + '_' + local;
    visit?.(binding.client, name);
    return '.' + name;
  });
}

export const dshDom = {
  centerCol: bindHostSelectors('.dsh-layout__centerCol'),
  composerCard: bindHostSelectors('.dsh-composer__card'),
  conversationHeader: bindHostSelectors('.dsh-conversation__header'),
  conversationRoot: bindHostSelectors('.dsh-conversation__root'),
  flatList: bindHostSelectors('.dsh-sessions__flatList'),
  frame: bindHostSelectors('.dsh-layout__frame'),
  groupSection: bindHostSelectors('.dsh-sessions__groupSection'),
  handle: bindHostSelectors('.dsh-layout__handle'),
  sidebarCol: bindHostSelectors('.dsh-layout__sidebarCol'),
  sidebarCollapsed: bindHostSelectors('.dsh-sidebar__collapsed'),
  tablePane: bindHostSelectors('.dsh-trajectory__tablePane'),
};
