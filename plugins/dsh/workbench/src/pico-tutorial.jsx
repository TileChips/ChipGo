import {dshDom} from './dsh-dom.mjs';
import React, {useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import {desktopBridge, loadBootstrap} from './bridge.js';
import {lz} from './i18n.js';
import {sameSessionId} from '../../shared/session-id.cjs';
import {promptTemplateAction} from './prompt-templates.jsx';
import {runBadgeState} from './format.mjs';
import {IconChip} from './icons.jsx';

const hero = '[data-phase="hero"]';
// The host frames span the composer seat. Only the nested panel is painted.
const questionCard = '[data-question-key] > section, [data-plan-review-key] > section';
const blockingOverlay = '#eda-boot-overlay, [role="dialog"][aria-modal="true"], [data-shortcut-modal="settings"]';
const visible = selector => [...document.querySelectorAll(selector)].find(node => {
  const r = node.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth &&
    !node.closest('[hidden], [inert]') && getComputedStyle(node).visibility === 'visible';
});

export function createPicoTutorial(ctx, {navigation, modelSetup, openTab, executionFeed}) {
  const workspaces = ctx.workspaces.list;
  const sessions = ctx.sessions.list;
  const status = ctx.uiSession.sessionStatus;
  const listeners = new Set();
  let offered = false;
  let started = false;
  let finished = false;
  let path;
  let windows;
  let sessionId = null;
  let drafted = false;
  let submitted = false;
  let busy = false;
  let failed = false;
  let run;
  let revealQuestion;
  let snapshot = {active:false};
  const keyOf = value => windows ? value.replaceAll('\\', '/').toLowerCase() : value;
  const project = () => path && workspaces.getSnapshot().items.find(row => keyOf(row.path) === keyOf(path));
  const pendingQuestion = () => {
    const request = status.getSnapshot().get(sessionId)?.pendingInteraction;
    return request && ['question','plan-review'].includes(request.kind) && !request.review ? request : null;
  };

  function publish() {
    const workspaceId = project()?.workspaceId;
    const current = navigation.getSnapshot();
    const active = started && !finished && !!workspaceId;
    const summary = sessions.getSnapshot().byId[sessionId];
    if (summary?.blank === false) submitted = true;
    const next = {active, waiting:offered && !started && !!workspaceId, workspaceId, sessionId,
      visible:active && (!sessionId || sameSessionId(sessionId, current.sessionId)), drafted, submitted, busy, failed,
      view:current.view, question:!!pendingQuestion(), result:runBadgeState(run), hasRun:!!run?.id};
    if (Object.keys(next).every(key => next[key] === snapshot[key])) return;
    snapshot = next;
    listeners.forEach(fn => fn());
  }

  async function begin() {
    if (!snapshot.waiting || !visible(hero) || visible(blockingOverlay)) return;
    started = true;
    try {
      await navigation.select('chat', null);
    } finally {
      publish();
    }
  }

  async function action(action) {
    if (action === 'state') return snapshot;
    if (!snapshot.active) throw Error('The example tour is unavailable');
    if (action === 'skip' || action === 'finish') {
      if (action === 'finish' && !['pass','fail'].includes(snapshot.result)) throw Error('The run has not reached a result');
      finished = true;
      publish();
      await desktopBridge().savePicoTutorial(action === 'skip' ? 'skipped' : 'finished');
      return snapshot;
    }
    if (busy) return snapshot;
    busy = true;
    failed = false;
    publish();
    try {
      if (action === 'project' && !sessionId) {
        const signal = ctx.layout.beginNavigation();
        const id = await ctx.sessions.create({workspaceId:project().workspaceId, agentPreset:'chipgo-backend'});
        if (!finished && !signal.aborted) {
          sessionId = id;
          ctx.uiWorkspace.openSession(id);
        }
      } else if (action === 'models') modelSetup.open();
      else if (['templates', 'template', 'answer', 'workbench', 'flow', 'results'].includes(action)) {
        if (!snapshot.visible || !sessionId) throw Error('Open the example tutorial conversation first');
        if (action === 'templates' || action === 'template') {
          if (snapshot.view !== 'chat' || submitted) throw Error('The example draft is unavailable');
          promptTemplateAction(action === 'templates' ? 'open-prompt-templates' : 'apply-prompt-template', 'implementation');
        } else if (action === 'answer') {
          await navigation.select('chat', sessionId);
          const question = pendingQuestion();
          if (question?.callId) revealQuestion?.(sessionId, question.callId);
          visible(questionCard)?.querySelector('[role="radio"], [role="checkbox"], button[aria-expanded="false"]')?.focus({preventScroll:true});
        } else {
          await openTab(sessionId, action === 'flow' ? 'flow' : 'overview');
        }
      } else throw Error('Unknown tutorial action');
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      busy = false;
      publish();
    }
    return snapshot;
  }

  function observeRun(id, value) {
    if (!sameSessionId(id, sessionId) || !value?.id || !snapshot.active) return;
    run = value;
    publish();
  }

  return {
    action, begin, observeRun,
    getSnapshot:() => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start() {
      let alive = true;
      const applied = ({detail}) => {
        if (!sameSessionId(detail.sessionId, sessionId) || detail.template !== 'implementation') return;
        drafted = true;
        publish();
      };
      window.addEventListener('chipgo-prompt-template-applied', applied);
      const off = [workspaces.subscribe(publish), sessions.subscribe(publish), navigation.subscribe(publish), status.subscribe(publish),
        executionFeed.subscribe(() => { const current = executionFeed.getSnapshot(); observeRun(current.sessionId, current.run); })];
      const offPanels = ctx.inject(['userQuestionPanels'], scope => {
        revealQuestion = scope.userQuestionPanels.reveal;
        return () => { revealQuestion = undefined; };
      });
      void Promise.all([loadBootstrap(), modelSetup.initialCheck]).then(([result]) => {
        if (!alive || !result?.picoTutorial?.pending) return;
        ({project:path} = result.picoTutorial);
        offered = true;
        windows = result.platform === 'win32';
        publish();
      });
      return () => {
        alive = false;
        offPanels?.();
        off.forEach(fn => fn());
        window.removeEventListener('chipgo-prompt-template-applied', applied);
      };
    },
  };
}

const copy = {
  project: [1, '从内置示例开始', 'Start with the built-in example', '打开内置示例，开始一次从 RTL 到版图的练习。', 'Open the bundled starter project to try the RTL-to-layout flow.'],
  templates: [2, '打开提示词模板', 'Open prompt templates', '展开提示词模板，找到「后端实现」。', 'Open Prompt templates and find Physical implementation.'],
  template: [2, '选择后端实现', 'Choose Physical implementation', '点击这个模板，将完整后端实现的提示词填入当前对话。', 'Choose this template to fill the current draft for the full implementation flow.'],
  send: [3, '检查并发送提示词', 'Review and send the prompt', '检查草稿，然后点击发送。还未配置模型时，先打开模型设置。', 'Review the draft, then use Send message. Open model settings if you still need to configure a model.'],
  waiting: [4, '等待 ChipGO 准备任务', 'Wait for ChipGO to prepare the task', 'ChipGO 会读取工程、约束和工艺配置。出现需要确认的问题时，请核对后回答。', 'ChipGO reads the project, constraints, and process configuration. Review and answer any confirmation questions.'],
  question: [4, '回答 ChipGO 的问题', 'Answer ChipGO’s question', '展开问题，核对任务规格或重跑选项，选择你的回答，再点击「提交」。', 'Expand the question if needed, review the task or rerun options, choose your answer, and select Submit.'],
  answer: [4, '有问题需要你回答', 'A question needs your answer', '回到示例对话，打开「回答问题」并提交你的选择。', 'Return to the example chat, open the question, and submit your choice.'],
  workbench: [5, '打开设计工作台', 'Open the design workbench', '在工作台跟踪示例的实现进度。有新的确认问题时，会提示你返回对话。', 'Follow the example run in Workbench. The tour will point you back to Chat if another question needs an answer.'],
  flow: [5, '切到流程页', 'Open Flow', '在流程页查看综合、布局布线和签核，各阶段日志会随运行更新。', 'Follow synthesis, place and route, and signoff in Flow. Stage logs update as the run progresses.'],
  running: [5, '跟踪执行进度', 'Follow the run', '继续观察阶段和日志。实际验收结果出来后，再到总览检查产物。', 'Follow the stages and logs. When the verdict arrives, inspect the deliverables in Overview.'],
  results: [6, '在总览查看结果', 'Review results in Overview', '打开工作台总览，检查时序、物理验收和设计产物。', 'Open Workbench Overview to check timing, physical acceptance, and deliverables.'],
  accepted: [6, '示例已通过验收', 'Example passed acceptance', '查看物理验收和设计产物，确认最终 GDSII 与报告都已生成。', 'Review physical acceptance and the deliverables for the final GDSII and reports.'],
  failed: [6, '检查本次运行的结果', 'Inspect the run outcome', '查看验收结果和实际日志，了解这次运行停在哪一步。', 'Read the acceptance results and logs to see where the run stopped.'],
};

const controls = {
  project:['project','打开示例','Open example'], templates:['templates','打开模板','Open templates'],
  send:['models','模型设置','Model settings'], answer:['answer','回答问题','Answer question'],
  question:['answer','回答问题','Answer question'],
  workbench:['workbench','打开工作台','Open Workbench'], flow:['flow','查看流程','Open Flow'],
  results:['results','查看总览','Open Overview'], accepted:['finish','完成教程','Finish tour'], failed:['finish','结束教程','End tour'],
};

export function tutorialHint(state) {
  if (!state.visible || visible(blockingOverlay)) return {};
  if (!state.sessionId) {
    const row = visible(`[data-row-key="workspace:${CSS.escape(state.workspaceId)}"]`);
    return {step:'project', target:row?.closest('[data-sidebar-collapsed]') ? undefined : row};
  }
  const chat = state.view === 'chat';
  const card = chat && visible(questionCard);
  if (card) return {step:'question', target:card};
  if (state.question) return {step:'answer', target:chat ? undefined : visible('[data-eda-surface-tab="chat"]')};
  if (!state.submitted && chat) {
    if (state.drafted) return {step:'send', target:visible('button[aria-label="Send message"], button[aria-label="发送消息"]')};
    const option = visible('[data-eda-prompt-template="implementation"]')?.closest('[role="menuitem"]');
    return option ? {step:'template', target:option} : {step:'templates', target:visible('[data-eda-prompt-templates]')};
  }
  if (!state.hasRun) return {step:'waiting'};
  const pageMenu = visible('[data-eda-select="page"] .eda-context-select-trigger');
  const tab = state.view === 'workbench' && document.querySelector('[data-eda-workbench] [data-eda-tab][aria-selected="true"]')?.dataset.edaTab;
  if (['pass','fail'].includes(state.result)) {
    if (tab !== 'overview') return {step:'results', target:visible('[data-eda-tab="overview"]') || pageMenu || visible('[data-eda-surface-tab="workbench"]')};
    return {step:state.result === 'pass' ? 'accepted' : 'failed', target:
      visible('[data-eda-status-action="delivery"], [data-eda-status-action="issues"]') || visible('[data-eda-acceptance]')};
  }
  if (state.view !== 'workbench') return {step:'workbench', target:visible('[data-eda-surface-tab="workbench"]')};
  return tab === 'flow' ? {step:'running'} : {step:'flow', target:visible('[data-eda-tab="flow"]') || pageMenu};
}

function popupPosition(target, popup, step) {
  const pad = 14;
  const gap = 22;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const minY = (document.getElementById('chipgo-caption')?.getBoundingClientRect().bottom ?? 0) + pad;
  const maxX = innerWidth - popup.width - pad;
  const maxY = innerHeight - popup.height - pad;
  if (!target) return {left:maxX, top:Math.max(minY,maxY)};
  const midX = target.left + target.width / 2;
  const midY = target.top + target.height / 2;
  const x = clamp(midX - popup.width / 2, pad, maxX);
  const y = clamp(midY - popup.height / 2, minY, maxY);
  const positions = [
    {left:target.right + gap, top:y, sx:target.right + gap, sy:clamp(midY,y+12,y+popup.height-12), ex:target.right+5, ey:midY},
    {left:x, top:target.bottom+gap, sx:clamp(midX,x+12,x+popup.width-12), sy:target.bottom+gap, ex:midX, ey:target.bottom+5},
    {left:x, top:target.top-popup.height-gap, sx:clamp(midX,x+12,x+popup.width-12), sy:target.top-gap, ex:midX, ey:target.top-5},
    {left:target.left-popup.width-gap, top:y, sx:target.left-gap, sy:clamp(midY,y+12,y+popup.height-12), ex:target.left-5, ey:midY},
  ];
  if (step === 'template') positions.unshift(positions.pop());
  if (step === 'send') {
    const composer = visible(dshDom.composerCard)?.getBoundingClientRect();
    if (composer && composer.top - popup.height - gap >= minY) {
      return {left:x, top:composer.top-popup.height-gap};
    }
  }
  return positions.find(p => p.left >= pad && p.left <= maxX && p.top >= minY && p.top <= maxY) ??
    {left:maxX, top:Math.max(minY,maxY)};
}

export function PicoTutorial({tutorial, t}) {
  const state = useSyncExternalStore(tutorial.subscribe, tutorial.getSnapshot);
  const [layout, setLayout] = useState(null);
  const popup = useRef(null);
  useLayoutEffect(() => {
    if (!state.waiting && !state.visible) { setLayout(null); return; }
    let frame;
    let fallback;
    let anchor;
    let tracking;
    let lastBounds;
    // A sidebar slide or a menu transform can move a target without resizing it.
    // Track only the active anchor, without querying the whole document each frame.
    function track() {
      tracking = undefined;
      if (!anchor) return;
      const bounds = anchor.getBoundingClientRect();
      if (!anchor.isConnected || bounds.left !== lastBounds.left || bounds.top !== lastBounds.top ||
          bounds.width !== lastBounds.width || bounds.height !== lastBounds.height) {
        measure();
      } else tracking = requestAnimationFrame(track);
    }
    const observeSize = new ResizeObserver(queue);
    function queue() {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(measure);
      fallback = setTimeout(measure, 100);
    }
    function measure() {
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
      frame = undefined;
      if (state.waiting) { void tutorial.begin().catch(() => {}); return; }
      const {step,target} = tutorialHint(state);
      if (target !== anchor) {
        if (anchor) observeSize.unobserve(anchor);
        anchor = target;
        if (anchor) observeSize.observe(anchor);
      }
      const bounds = target?.getBoundingClientRect();
      lastBounds = bounds;
      if (target && tracking === undefined) tracking = requestAnimationFrame(track);
      const rect = bounds && {left:Math.max(0,bounds.left), top:Math.max(0,bounds.top),
        radius:getComputedStyle(target).borderTopLeftRadius,
        right:Math.min(innerWidth,bounds.right), bottom:Math.min(innerHeight,bounds.bottom)};
      if (rect) { rect.width = rect.right - rect.left; rect.height = rect.bottom - rect.top; }
      const next = step ? {step, rect, pos:popupPosition(rect, popup.current?.getBoundingClientRect() ?? {width:310,height:158}, step)} : null;
      setLayout(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    }
    const activate = event => {
      if (state.sessionId || !(event.target instanceof Element) || event.target.closest('button')) return;
      if (anchor?.contains(event.target) && tutorialHint(state).step === 'project') void tutorial.action('project').catch(() => {});
    };
    const changes = new MutationObserver(records => {
      if (records.some(record => !record.target.closest?.('[data-eda-pico-tour]'))) queue();
    });
    changes.observe(document.documentElement, {subtree:true, childList:true, attributes:true,
      attributeFilter:['hidden','inert','aria-expanded','aria-selected','data-phase','data-question-key','data-plan-review-key','data-eda-appearance','data-eda-boot','data-sidebar-collapsed']});
    document.addEventListener('click', activate);
    window.addEventListener('resize', queue);
    document.addEventListener('scroll', queue, true);
    if (popup.current) observeSize.observe(popup.current);
    queue();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
      cancelAnimationFrame(tracking);
      observeSize.disconnect();
      changes.disconnect();
      document.removeEventListener('click', activate);
      window.removeEventListener('resize', queue);
      document.removeEventListener('scroll', queue, true);
    };
  }, [state, tutorial, layout?.step, t?.('__lang')]);
  if (!state.visible || !layout) return null;
  const {step, rect, pos} = layout;
  const [number, zh, en, zhBody, enBody] = copy[step];
  const button = controls[step];
  const run = name => void tutorial.action(name).catch(() => {});
  return createPortal(<div data-eda-pico-tour={step}>
    {rect && <div aria-hidden="true" className="eda-tour-spotlight" data-eda-tour-spotlight
      style={{left:rect.left-3,top:rect.top-3,width:rect.width+6,height:rect.height+6,
        borderRadius:rect.radius === '0px' ? undefined : `calc(${rect.radius} + 3px)`}}/>}
    {pos.sx !== undefined && <svg className="eda-tour-arrow" aria-hidden="true">
      <defs><marker id="eda-tour-arrow-tip" markerWidth="7" markerHeight="7" viewBox="0 0 10 10" refX="8" refY="5" orient="auto">
        <path d="M1 1L8 5L1 9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"/>
      </marker></defs>
      <path d={`M${pos.sx} ${pos.sy} L${pos.ex} ${pos.ey}`} markerEnd="url(#eda-tour-arrow-tip)"/>
    </svg>}
    <aside ref={popup} className="eda-tour-note" aria-labelledby="eda-tour-title" style={{left:pos.left,top:pos.top}}>
      <div className="eda-tour-heading"><IconChip size={16}/><span>{lz('示例入门教程','example walkthrough')}</span><span className="eda-tour-count">{number} / 6</span></div>
      <div aria-live="polite"><h2 id="eda-tour-title">{lz(zh,en)}</h2><p>{lz(zhBody,enBody)}</p></div>
      {state.failed && <p role="alert">{lz('操作未完成，请重试。','Try the action again.')}</p>}
      <div className="eda-tour-actions">
        <button type="button" className="eda-btn eda-btn-quiet" onClick={() => run('skip')}>{lz('跳过教程','Skip tour')}</button>
        {button && <button type="button" className="eda-btn eda-btn-primary" disabled={state.busy} onClick={() => run(button[0])}>{lz(button[1],button[2])}</button>}
      </div>
    </aside>
  </div>, document.body);
}
