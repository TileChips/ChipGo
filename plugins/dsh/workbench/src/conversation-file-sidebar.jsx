import {useSyncExternalStore} from 'react';
import {baseName, projectFileTree} from './bridge.js';
import {FileSidebar, fileTabKey} from './file-sidebar.jsx';
import {readTurnChange,diffText} from './turn-files.jsx';
import {toggleWorkbenchSidebar} from './presentation.js';
import {lz} from './i18n.js';
import {collectTreePages, readProjectTreeFile} from './project-file-source.mjs';

export function createConversationFileSidebar(ctx, navigation) {
  const nativeSidebar = ctx.sidebarRight;
  const nativeToggle = nativeSidebar.toggleExpanded;
  let openRequest=0;
  const subscribers = new Set();
  let scope;
  let snapshot = {open:false, fullscreen:false, files:[], selected:null};

  function publish(change) {
    snapshot = {...snapshot, ...change};
    for (const subscriber of subscribers) subscriber();
  }

  function syncScope() {
    const {sessionId} = navigation.getSnapshot();
    const selected = ctx.uiWorkspace.selection.getSnapshot();
    const id = sessionId || selected.sessionId;
    const cwd = ctx.sessions.list.getSnapshot().byId[id]?.cwd || '';
    if (scope && scope.id === id && scope.cwd === cwd) return;
    const current = {id, cwd, source:null};
    if (cwd) {
      current.source = {
        key: JSON.stringify([id, cwd]),
        label: baseName(cwd),
        absoluteRoot: cwd,
        async list(path) {
          const {entries, truncated} = await collectTreePages(async offset => {
            const response = await projectFileTree({cwd, path, mode:'list', offset});
            if (!response.ok) throw Error(response.message || lz('无法读取项目目录', 'Cannot read project folder'));
            return response.value;
          });
          return {rows:entries, truncated};
        },
        open: path => openFile(path, current),
      };
    }
    scope = current;
    publish({files:[], selected:null});
  }

  function openPanel() {
    if (!snapshot.open) publish({open:true, fullscreen:false});
  }

  async function openFile(path, current = scope, line) {
    const request=++openRequest;
    if (!current?.cwd) throw Error(lz('请先选择项目。', 'Choose a project first.'));
    const readWindow = reportWindow => readProjectTreeFile(projectFileTree, current.cwd, path, reportWindow);
    const preview = await readWindow();
    if (request!==openRequest || scope !== current || ctx.layout.panelInfo.getSnapshot().activePanelId) {
      throw Error(lz('当前项目已切换。', 'The active project changed.'));
    }
    const file = {...preview, path, kind:'code', readWindow,view:line?{line}:undefined};
    const key = fileTabKey(file);
    openPanel();
    publish({files:snapshot.files.some(item => fileTabKey(item) === key) ? snapshot.files.map(item=>fileTabKey(item)===key?file:item) : [...snapshot.files, file], selected:key});
    return {path};
  }

  function openPath(sessionId,path,line){
    if(scope?.id!==sessionId)return Promise.reject(Error(lz('对话已切换','Conversation changed')));
    const root=scope.cwd.replaceAll('\\','/').replace(/\/$/,'');
    const normalized=path.replaceAll('\\','/');
    const windows=/^(?:[a-z]:|\/\/)/i.test(root);
    const inside=(windows?normalized.toLowerCase():normalized).startsWith((windows?root.toLowerCase():root)+'/');
    return openFile(inside?normalized.slice(root.length+1):normalized,scope,line);
  }
  async function openChange(sessionId,seq,index){
    const owner=scope,request=++openRequest;
    if(!owner || owner.id!==sessionId)throw Error(lz('对话已切换','Conversation changed'));
    const diff=await readTurnChange('diff',sessionId,seq,index);
    if(scope!==owner || openRequest!==request || ctx.layout.panelInfo.getSnapshot().activePanelId)return;
    const key=JSON.stringify([sessionId,seq,index]);
    const file={tabKey:key,path:diff.display,kind:'diff',text:diffText(diff)};
    openPanel();
    publish({files:snapshot.files.some(f=>fileTabKey(f)===key)?snapshot.files:[...snapshot.files,file],selected:key});
    return {path:file.path};
  }

  function select(selected) { publish({selected}); }
  function closeTab(key) {
    const index = snapshot.files.findIndex(item => fileTabKey(item) === key);
    if (index < 0) return;
    const files = snapshot.files.filter(item => fileTabKey(item) !== key);
    const fallback = files[Math.min(index, files.length - 1)];
    publish({files, selected:snapshot.selected === key ? fallback && fileTabKey(fallback) : snapshot.selected});
  }

  function close() { openRequest++; publish({open:false, fullscreen:false}); }
  function toggle() { snapshot.open ? close() : openPanel(); }
  return {
    start() {
      const stops = [navigation, ctx.uiWorkspace.selection, ctx.sessions.list].map(store => store.subscribe(syncScope));
      // Route the existing configurable sidebar shortcut through the product launcher.
      const toggleConversationPanel = () => {
        if (navigation.getSnapshot().view==='workbench') toggleWorkbenchSidebar();
        else toggle();
      };
      nativeSidebar.toggleExpanded = toggleConversationPanel;
      syncScope();
      return () => {
        stops.forEach(stop => stop());
        if (nativeSidebar.toggleExpanded === toggleConversationPanel) nativeSidebar.toggleExpanded = nativeToggle;
      };
    },
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    getSnapshot: () => snapshot,
    getSource: () => scope?.source,
    toggle,
    close,
    select,
    closeTab,
    openPath,
    openChange,
    fullscreen: fullscreen => publish({fullscreen}),
    action({action, path,seq,index,line}) {
      if(action==='open-change')return openChange(scope?.id,seq,index);
      if (action === 'open-file') return openFile(path,scope,line);
      if (action === 'open') openPanel();
      if (action === 'close') close();
      if (action === 'fullscreen' || action === 'restore') {
        if (!snapshot.open) throw Error(lz('请先打开右侧栏。', 'Open the right sidebar first.'));
        if (action === 'restore' && document.querySelector('[data-eda-file-sidebar-narrow]') && !snapshot.fullscreen) close();
        else publish({fullscreen:action === 'fullscreen'});
      }
    },
  };
}

export function ConversationFileSidebar({sidebar, layout}) {
  const {open, fullscreen, files, selected} = useSyncExternalStore(sidebar.subscribe, sidebar.getSnapshot);
  const {activePanelId} = useSyncExternalStore(layout.subscribe, layout.getSnapshot);
  const source = sidebar.getSource();
  if (!open || activePanelId) return null;
  return <FileSidebar key={source?.key} files={files} file={files.find(item => fileTabKey(item) === selected)}
    fullscreen={fullscreen} onToggleFullscreen={sidebar.fullscreen} onClose={sidebar.close}
    onSelect={sidebar.select} onCloseTab={sidebar.closeTab} emptyTreeSource={source}
    emptyMessage={lz('从左侧选择项目后，即可浏览文件。', 'Select a project on the left to browse its files.')}
    readerOptions={doc => doc.kind!=='diff' && source && ({
      treeSource:source, breadcrumbRoot:source.label, browseBreadcrumbRoot:true,
      openSibling:source.open,
      browseFiles:async path => (await source.list(path)).rows.filter(row => row.kind === 'file' && row.previewable !== false),
    })}/>;
}
