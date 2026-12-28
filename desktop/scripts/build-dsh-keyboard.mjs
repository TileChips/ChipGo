import fs from 'node:fs';
import path from 'node:path';

import {transformSync} from 'esbuild';

// Normalize upstream minification before applying the reviewed structural edits.
export function normalizeClient(text) {
  return transformSync(text, {charset:'utf8',target:'esnext',supported:{'template-literal':false},treeShaking:false}).code;
}

export function replaceOne(source, original, replacement) {
  const pattern = original.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const matches = [...source.matchAll(new RegExp(pattern, 'g'))];
  if (matches.length !== 1) throw Error(`DSH anchor matched ${matches.length} times: ${original.trim().slice(0,140)}`);
  const [{index, 0:match}] = matches;
  return source.slice(0,index) + replacement + source.slice(index+match.length);
}

export function readPinnedClient(desktopDir, folder) {
  const local = path.join(desktopDir, 'src', folder);
  const {name, version} = JSON.parse(fs.readFileSync(path.join(local, 'package.json'), 'utf8'));
  const upstream = path.join(desktopDir, '../node_modules', name);
  const source = JSON.parse(fs.readFileSync(path.join(upstream, 'package.json'), 'utf8'));
  if (source.name !== name || source.version !== version) {
    throw new Error(`Review the ${folder} adapter for ${source.name}@${source.version}`);
  }
  const license = fs.readFileSync(path.join(upstream, 'LICENSE'), 'utf8');
  const bundle = normalizeClient(fs.readFileSync(path.join(upstream, 'lib/client.js'), 'utf8'));
  const output = (text, basename = 'client.js') => ({file: path.join(local, 'lib', basename), text});
  const licensed = text => `/*! Adapted from ${name} ${version}.\n${license}\n*/\n${text}`;
  return {local, upstream, bundle, output, licensed};
}

export function compileTrajectoryKeyboard(desktopDir) {
  const client = readPinnedClient(desktopDir, 'trajectory-client');
  const {local, output, licensed} = client;
  let {bundle} = client;
  const handler = fs.readFileSync(path.join(local, 'keyboard.mjs'), 'utf8').replace('export function handleTimelineKey', 'function handleTimelineKey');
  const actions = fs.readFileSync(path.join(local,'actions.mjs'),'utf8').trim();
  bundle=replaceOne(bundle,'function TrajectoryTable({',actions+'\nfunction TrajectoryTable({');
  bundle=replaceOne(bundle,`const historyRowOffset = hasOlderRecords ? 1 : 0;
			return`,`const historyRowOffset = hasOlderRecords ? 1 : 0;
    useTrajectoryAction(rootRef, args=>{
      const tabs=selected ? detailTabs(selected).map(tab=>tab.id) : [];
      if(args.action==='state')return {index:selected?.cell.index??null,tab:activeTab,tabs,open:!!(selected||selectedRequest)};
      if(args.action==='close'){clearAllSelections();return {closed:true};}
      if(args.action==='select'){
        const record=allRecords.find(record=>record.cell.index===args.index);
        if(!record)throw Error('Record is unavailable in the loaded trajectory');
        openRecordSummary(record);
        onRecordSelect?.(args.index);
        pendingScrollRecordId.current=trajectoryRecordId(record.cell);
        return {index:args.index};
      }
      if(args.action==='tab'){
        if(!tabs.includes(args.tab))throw Error('Tab is unavailable for this record');
        activateTab(args.tab);
        return {tab:args.tab};
      }
      const wrapped=args.enabled??!codeWrappingOnOpen;
      setCodeWrappingOnOpen(wrapped);
      stringWrapping?.setDefault(wrapped);
      return {wrapped};
    });
    return`);
  bundle=replaceOne(bundle,'className: TrajectoryTable_module_css_default.split,','"data-chipgo-trajectory-table": true, className: TrajectoryTable_module_css_default.split,');
  bundle=replaceOne(bundle,'if (model === null) return (0, react_jsx_runtime.jsx)("section", {',`useTrajectoryAction(rootRef, args=>trajectoryTimelineAction(args,{
    model,mode,range,domainStart,domainDuration,onRangeChange,
    setViewport:next=>{setAnimateViewport(false);setViewport(next);},
  }));
  if (model === null) return (0, react_jsx_runtime.jsx)("section", {`);
  const timelineMarker='className: TrajectoryTimeline_module_css_default.root,';
  if(bundle.split(timelineMarker).length!==3)throw Error('Trajectory timeline roots changed');
  bundle=bundle.replaceAll(timelineMarker,'"data-chipgo-trajectory-timeline": true, '+timelineMarker);
  bundle=replaceOne(bundle,'const [timelineSelection, setTimelineSelection] = (0, react.useState)(null);',`const [timelineSelection, setTimelineSelection] = (0, react.useState)(null);
    const trajectoryRoot=(0,react.useRef)(null);
    const [composerVisible,setComposerVisible]=(0,react.useState)(true);`);
  bundle=replaceOne(bundle,`className: views_module_css_default.root,
				"data-conversation-composer-overlay": "",`,`ref:trajectoryRoot,
        "data-chipgo-trajectory-page":true,
        "data-cm-composer-hidden":!composerVisible||undefined,
        className: views_module_css_default.root,
        "data-conversation-composer-overlay": "",`);
  bundle=replaceOne(bundle,`return true;
			}, [hasResidentOlderHistory, loadOlder]);`,`return true;
    }, [hasResidentOlderHistory, loadOlder]);
    useTrajectoryAction(trajectoryRoot, async args=>{
      if(args.action==='composer'){setComposerVisible(args.expanded);return {expanded:args.expanded};}
      if(args.action==='state')return {mode:timelineMode,query:searchQuery,matches:searchMatchIndexes?.size??null,
        allTurnsCollapsed,allAssistantsCollapsed,hasOlderHistory,
        turns:collapsibleTurnIds.slice(0,1000).map(turn=>({turn,collapsed:collapsedTurns.has(turn)})),
        assistants:collapsibleAssistantIds.slice(0,1000).map(id=>({id,collapsed:collapsedAssistants.has(id)}))};
      if(args.action==='search'){setSearchQuery(args.query);return {query:args.query};}
      if(args.action==='mode'){
        setActualDuration(['duration','actual'].includes(args.mode));
        setActualTime(['time','actual'].includes(args.mode));
        setTimelineSelection(null);
        return {mode:args.mode};
      }
      if(args.action==='turn'){
        if(!collapsibleTurnIds.includes(args.turn))throw Error('Turn is unavailable for folding');
        if(collapsedTurns.has(args.turn)!==args.collapsed)toggleTurn(args.turn);
        return {turn:args.turn,collapsed:args.collapsed};
      }
      if(args.action==='assistant'){
        if(!collapsibleAssistantIds.includes(args.id))throw Error('Assistant record is unavailable for folding');
        if(collapsedAssistants.has(args.id)!==args.collapsed)toggleAssistant(args.id);
        return {id:args.id,collapsed:args.collapsed};
      }
      if(args.action==='turns'){toggleAllTurns();return {collapsed:!allTurnsCollapsed};}
      if(args.action==='assistants'){toggleAllAssistants();return {collapsed:!allAssistantsCollapsed};}
      return {loaded:hasOlderHistory && await loadEarlierHistory()};
    });`);

  const toolbar = '(0, react_jsx_runtime.jsx)(TrajectoryToolbar, {';
  bundle=replaceOne(bundle,toolbar,`(0,react_jsx_runtime.jsxs)("div", {
    className:"eda-trajectory-toolbar",
    children:[(0,react_jsx_runtime.jsx)("button",{
      type:"button",className:"eda-trajectory-collapse","aria-expanded":composerVisible,
      onClick:()=>setComposerVisible(value=>!value),
      children: document.documentElement.lang.startsWith("zh")
        ? (composerVisible?"收起输入框":"展开输入框") : (composerVisible?"Hide input":"Show input")
    }),`+toolbar);
  bundle=replaceOne(bundle,'onSearchQueryChange: setSearchQuery,\n\t\t\t\t\t\tt\n\t\t\t\t\t}),',
    'onSearchQueryChange: setSearchQuery, t })]}),');
  bundle = replaceOne(bundle, 'const TrajectoryTimeline =', `${handler.trim()}\n\t\tconst TrajectoryTimeline =`);
  bundle = replaceOne(bundle, 'const [draft, setDraft] = (0, react.useState)(null);', `const [pointerDraft, setDraft] = (0, react.useState)(null);
      const [keyboardCursor, setKeyboardCursor] = (0, react.useState)(null);
      const keyboardSelection = resolveTimelineCursor(model, keyboardCursor);
      const keyboardIndex = keyboardSelection?.focus.index ?? null;
      const draft = keyboardSelection?.range ?? pointerDraft;`);
  bundle = replaceOne(bundle, `const onKeyDown = (event) => {
\t\t\t\tif (event.key !== "Escape" || range === null) return;
\t\t\t\tevent.preventDefault();
\t\t\t\tonRangeChange(null);
\t\t\t};`, `const onKeyDown = event => handleTimelineKey(event, {
        cursor: keyboardSelection, model, selectedIndex, range, domainStart, domainDuration, fullDuration,
        minimumDuration: mode === 'sequence' ? MINIMUM_ZOOM_OPERATIONS : 20,
        setCursor: setKeyboardCursor,
        setViewport: next => { setAnimateViewport(false); setViewport(next); },
        onRangeChange, onRecordSelect,
      });
      const clearKeyboardCursor = () => setKeyboardCursor(null);`);
  bundle = replaceOne(bundle, `"aria-label": t("timeline.overviewAria"),
\t\t\t\t\t\ttabIndex: 0,
\t\t\t\t\t\tonKeyDown,
\t\t\t\t\t\tonPointerDown,`, `"aria-label": t("timeline.overviewAria"),
            "aria-description": t("timeline.keyboardHelp"),
            "aria-keyshortcuts": "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Home End Enter Space Escape + - PageUp PageDown 0",
            "data-chipgo-trajectory-keyboard": true,
            role: "group",
            tabIndex: 0,
            onKeyDown,
            onBlur: clearKeyboardCursor,
            onPointerDown: event => { clearKeyboardCursor(); onPointerDown(event); },`);
  bundle = replaceOne(bundle, 'hover !== null && hover.recordIndex === null && draft === null', `keyboardIndex !== null && (0, react_jsx_runtime.jsx)("span", {
              role: "status",
              className: "eda-keyboard-status",
              children: t("timeline.keyboardEvent").replace("{position}", model.spans.findIndex(span => span.index === keyboardIndex) + 1).replace("{total}", model.spans.length)
            }),
            hover !== null && hover.recordIndex === null && draft === null`);
  bundle = replaceOne(bundle, 'function TimelineSpanBar({ span,', 'function TimelineSpanBar({ span, keyboardIndex,');
  bundle = replaceOne(bundle, '(TimelineSpanBar, { span,', '(TimelineSpanBar, { span, keyboardIndex,');
  bundle = replaceOne(bundle, '"data-hovered": hovered,', '"data-hovered": hovered, "data-keyboard-current": keyboardIndex === span.index || void 0,');
  bundle = replaceOne(bundle, '"timeline.overviewAria": "时间线概览；水平拖动可聚焦事件",', `"timeline.overviewAria": "时间线概览",
      "timeline.keyboardHelp": "左右方向键浏览事件，Shift 加方向键选取范围，回车确认，加减键缩放，Page Up 和 Page Down 平移，0 重置缩放，Esc 清除选区。",
      "timeline.keyboardEvent": "事件 {position} / {total}",`);
  bundle = replaceOne(bundle, '"timeline.overviewAria": "Timeline overview; drag horizontally to focus events",', `"timeline.overviewAria": "Timeline overview",
      "timeline.keyboardHelp": "Use Left and Right to browse events, Shift with an arrow to select a range, Enter to confirm, plus and minus to zoom, Page Up and Page Down to pan, 0 to reset zoom, and Escape to clear the range.",
      "timeline.keyboardEvent": "Event {position} of {total}",`);
  bundle = replaceOne(bundle, 'function TrajectoryTimeline2({ t, turns, mode, range,', 'function TrajectoryTimeline2({ t, turns, mode, range, renderStageBands,');
  bundle = replaceOne(bundle, '"column.tools": "工具",', '"column.tools": "工具", "column.stage": "阶段",');
  bundle = replaceOne(bundle, '"column.tools": "Tools",', '"column.tools": "Tools", "column.stage": "Stage",');
  bundle = replaceOne(bundle, '(0, react_jsx_runtime.jsx)("span", { children: t("column.tools") })',
    `(0, react_jsx_runtime.jsx)("span", { children: t("column.tools") }),
          (0, react_jsx_runtime.jsx)("span", {"data-eda-trajectory-stage-label": true, children: t("column.stage")})`);
  bundle = replaceOne(bundle, 'end: spans.length + offset + 1,', `end: spans.length + offset + 1,
          realStart: cell.startedAt, realEnd: cellRange(cell)?.end, callId: cell.callId, recordId: trajectoryRecordId(cell),`);
  bundle = replaceOne(bundle, '...range,\n\t\t\t\t\t\tindex: cell.index,', `...range,
            realStart: range.start, realEnd: range.end, callId: cell.callId, recordId: trajectoryRecordId(cell),
            index: cell.index,`);
  bundle = replaceOne(bundle, '(0, react_jsx_runtime.jsx)("div", {\n\t\t\t\t\t\t\t\tclassName: TrajectoryTimeline_module_css_default.turnBoundaries,', `renderStageBands?.({model, mode, domainStyle:projectedDomainStyle, animate:animateViewport}),
              (0, react_jsx_runtime.jsx)("div", {
                className: TrajectoryTimeline_module_css_default.turnBoundaries,`);
  bundle = replaceOne(bundle, 'turns: timelineTurns,\n\t\t\t\t\t\tmode: timelineMode,', `turns: timelineTurns,
            mode: timelineMode,
            renderStageBands: owner => renderSlot("conversation.trajectory.stage-bands", owner),`);
  bundle = replaceOne(bundle, 'children: { "conversation.trajectory.images": {', `children: { "conversation.trajectory.stage-bands": {kind:"single", scope:"session"}, "conversation.trajectory.images": {`);
  // Keep each call's catalog at the same replay boundary as its individual schema.
  // Calls sharing a header share the same array, including nested tool calls.
  bundle = replaceOne(bundle,'function captureSchemas(block, toolsByName, output) {',
    'function captureSchemas(block, toolsByName, output, catalogs, tools) {\n            catalogs.set(block.callId, tools);');
  bundle = replaceOne(bundle,'captureSchemas(child, toolsByName, output);','captureSchemas(child, toolsByName, output, catalogs, tools);');
  bundle = replaceOne(bundle,'const callSchemas = /* @__PURE__ */ new Map();','const callSchemas = new Map(), toolCatalogs = new Map();');
  bundle = replaceOne(bundle,'captureSchemas(data.root, previousTools, callSchemas);','captureSchemas(data.root, previousTools, callSchemas, toolCatalogs, previousHeader.prompt.tools);');
  bundle = replaceOne(bundle,'callSchemas,\n\t\t\t\t\tpartial,','callSchemas, toolCatalogs,\n\t\t\t\t\tpartial,');
  bundle = replaceOne(bundle,'requestNumbers: sessionRequestNumbers, turns,','requestNumbers: sessionRequestNumbers, toolCatalogs, inspectCatalog, turns,');
  bundle = replaceOne(bundle,'turns: timelineTurns,\n\t\t\t\t\t\t\tstreamingCells,','turns: timelineTurns, toolCatalogs: completeInspection.toolCatalogs, inspectCatalog,\n\t\t\t\t\t\t\tstreamingCells,');
  bundle = replaceOne(bundle,'const inspectCallId = focus?.kind === "tool-call" ? focus.callId : null;',
    'const inspectCatalog = focus?.tab === "tool-list"; const inspectCallId = focus?.kind === "tool-call" ? focus.callId : null;');
  bundle = replaceOne(bundle,'openRecordSummaryRef.current(target);','openRecordSummaryRef.current(target);\n                if (inspectCatalog) activateTab("tool-list");');
  const toolTiming='labelKey: "tab.schema" }, { id: "timing", labelKey: "tab.timing" }]';
  bundle = replaceOne(bundle,toolTiming,toolTiming.slice(0,-1)+', ...(["tool","subtool"].includes(record2.cell.kind) ? [{id:"tool-list",labelKey:"tab.toolList"}] : [])]');
  for(const [timing,label] of [['计时','工具列表'],['Timing','Tool list']]){
    const key=`"tab.timing": "${timing}",`;
    bundle=bundle.replaceAll(key,`${key} "tab.toolList": "${label}",`);
  }
  const timingPanel='!promptSelected && selected !== void 0 && activeTab === "timing" &&';
  bundle=replaceOne(bundle,timingPanel,`!promptSelected && selected && activeTab === "tool-list" && renderSlot("conversation.trajectory.tool-list", {
                  callId:selected.cell.callId, recorded:toolCatalogs?.get(selected.cell.callId),
                  renderTools:tools=>(0,react_jsx_runtime.jsx)(ToolCatalog,{tools,stringWrapping,t,initialTool:selected.cell.toolName})
                }),\n                ${timingPanel}`);
  bundle=replaceOne(bundle,'"conversation.trajectory.stage-bands": {kind:', '"conversation.trajectory.tool-list": {kind:"single",scope:"session"}, "conversation.trajectory.stage-bands": {kind:');
  bundle=replaceOne(bundle,'function ToolCatalog({ tools, stringWrapping, t })','function ToolCatalog({ tools, stringWrapping, t, initialTool })');
  bundle=replaceOne(bundle,'(ToolCatalogItems, { tools, stringWrapping, t })','(ToolCatalogItems, { tools, stringWrapping, t, initialTool })');
  bundle=replaceOne(bundle,'function ToolCatalogItems({ tools, stringWrapping, t })','function ToolCatalogItems({ tools, stringWrapping, t, initialTool })');
  bundle=replaceOne(bundle,'className: TrajectoryTable_module_css_default.toolCatalogItem,','open: tool.name === initialTool || undefined,\n                    className: TrajectoryTable_module_css_default.toolCatalogItem,');
  return output(licensed(bundle));
}

export function compileTerminalKeyboard(desktopDir) {
  const {upstream, bundle, output, licensed} = readPinnedClient(desktopDir, 'terminal-client');
  const patched = replaceOne(bundle, `chip?.addEventListener("dblclick", rename);
\t\t\t\treturn () => {
\t\t\t\t\tchip?.removeEventListener("dblclick", rename);
\t\t\t\t};`, `const onRenameKey = event => {
          if (event.key !== "F2" || event.repeat || event.isComposing || event.target !== chip) return;
          event.preventDefault();
          rename(event);
        };
        chip?.addEventListener("dblclick", rename);
        chip?.addEventListener("keydown", onRenameKey);
        return () => {
          chip?.removeEventListener("dblclick", rename);
          chip?.removeEventListener("keydown", onRenameKey);
        };`);
  const editor = replaceOne(patched, `if (event.key === "Escape") {
\t\t\t\t\t\tcancelled.current = true;
\t\t\t\t\t\tevent.currentTarget.blur();
\t\t\t\t\t} else if (event.key === "Enter") event.currentTarget.blur();`, `if (event.key !== "Escape" && event.key !== "Enter") return;
          event.preventDefault();
          cancelled.current = event.key === "Escape";
          const chip = event.currentTarget.closest("[data-dockkit-tab], [data-dockkit-float-grip]");
          event.currentTarget.blur();
          if (chip?.isConnected) chip.focus({preventScroll: true});`);
  const title = replaceOne(editor, 'ref: label,', `ref: label,
        "data-chipgo-terminal-title": true,
        "aria-keyshortcuts": "F2",`);
  const chunk = 'client.terminal.js';
  const body = replaceOne(normalizeClient(fs.readFileSync(path.join(upstream, 'lib', chunk), 'utf8')),
    'if (visible && state.writable) terminal.current.focus();',
    `const dockControl = document.activeElement?.closest("[data-dockkit-tab], [data-dockkit-float-grip], [data-dockkit-float-resize], [data-dockkit-divider]");
        if (visible && state.writable && !dockControl) terminal.current.focus();`);
  return [
    output(licensed(title)),
    output(licensed(body), chunk),
  ];
}
