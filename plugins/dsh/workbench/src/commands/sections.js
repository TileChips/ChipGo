import {settleView} from '../presentation.js';

export function focusWorkbenchCard(target) {
  if (!target) return;
  const root = document.querySelector('[data-eda-workbench-scroll]');
  if (!root) return;
  const card = target.closest('.eda-card') || target;
  root.scrollTo({
    top: Math.max(
      0,
      root.scrollTop + card.getBoundingClientRect().top - root.getBoundingClientRect().top - 16,
    ),
    behavior: 'instant',
  });
}

export async function sectionCommand(args, tab, setTab) {
  const targets = {
    pipeline: '[data-eda-pipeline]',
    top: '[data-eda-workbench-scope]',
    comparison: '[data-eda-run-comparison]',
    layout: '[data-eda-workbench-implementation]',
    metrics: '[data-eda-overview-metrics]',
    engineering: '[data-eda-engineering]',
    memory: '[data-eda-scroll=memory]',
    'design-inputs': '[data-eda-design-inputs] > .eda-file-list',
    'design-requirements': '.eda-spec-form',
    artifacts: '[data-eda-workbench-artifacts]',
    reports: '[data-eda-report-files]',
    acceptance: '[data-eda-acceptance]',
    paths: '[data-eda-scroll=paths]',
    evidence: '[data-eda-scroll=evidence]',
    timing: '[data-eda-scroll=timing]',
  };
  const additionalTargets = {
    'qor-stages': '[data-eda-opt-matrix]',
    'optimization-parameters': '[data-eda-opt-parameters]',
    pareto: '[data-eda-opt-pareto]',
    constraints: '[data-eda-constraint-view]',
    'run-log': '[data-eda-run-log]',
    environment: '[data-eda-environment-check]',
    'execution-timeline': '[data-eda-execution-timeline]',
    'slack-histogram': '[data-eda-slack-histogram]',
  };
  const selector = targets[args.section] || additionalTargets[args.section];
  if (!selector) throw Error('Unknown section');
  const targetTab = args.section === 'engineering' && tab === 'flow' ? 'history' : tab;
  if (targetTab !== tab) {
    setTab(targetTab);
    // The frame fallback in settleView can fire before React commits a
    // heavy panel in a background window. Wait for the selected panel.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && document.getElementById('eda-page-' + targetTab)?.hidden) {
      await settleView();
    }
  }
  await settleView();
  if (args.action === 'focus-section' && args.section === 'top') {
    document.querySelector('[data-eda-workbench-scroll]')?.scrollTo({top: 0, behavior: 'instant'});
    document
      .querySelectorAll(
        `#eda-page-${tab}:not([hidden]) :is(.eda-scroll-region,.eda-file-list,.eda-activity)`,
      )
      .forEach((element) => element.scrollTo({top: 0, left: 0, behavior: 'instant'}));
    return {section: 'top'};
  }
  const target =
    document.querySelector(`#eda-page-${targetTab}:not([hidden]) ${selector}`) ||
    (args.section === 'top' ? document.querySelector(selector) : null);
  if (!target) throw Error(`Section ${args.section} is unavailable in ${targetTab}`);
  if (args.action === 'scroll-section') {
    if (args.section === 'design-requirements') {
      const root = target.closest('[data-eda-workbench-scroll]');
      focusWorkbenchCard(target);
      const start = root.scrollTop;
      root.scrollTo({top: start + (args.top ?? 0), behavior: 'instant'});
      return {
        section: args.section,
        top: root.scrollTop - start,
        scrollHeight: target.scrollHeight,
        clientHeight: root.clientHeight,
      };
    }
    const area =
      args.section === 'constraints'
        ? target.querySelector('.eda-sdc-lines')
        : args.section === 'qor-stages'
          ? target.querySelector('.eda-opt-matrix-scroll')
          : ['design-inputs', 'paths', 'reports', 'evidence', 'memory', 'timing'].includes(
                args.section,
              )
            ? target
            : null;
    if (!area) throw Error('Section has no independent scroll area');
    area.scrollTo({top: args.top ?? 0, behavior: 'instant'});
    return {
      section: args.section,
      top: area.scrollTop,
      scrollHeight: area.scrollHeight,
      clientHeight: area.clientHeight,
    };
  }
  for (let parent = target.parentElement; parent; parent = parent.parentElement)
    if (parent.tagName === 'DETAILS') parent.open = true;
  focusWorkbenchCard(target);
  return {section: args.section};
}
