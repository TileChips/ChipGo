import {lz} from '../i18n.js';

const destinations = new Map([
  ...[
    'optimization-select',
    'optimization-pin',
    'optimization-expand',
    'optimization-compare-failure',
    'optimization-parameters-open',
    'optimization-parameter-edit',
    'optimization-parameters-reset',
    'optimization-stage',
    'optimization-source',
  ].map((action) => [action, 'optimization']),
  ...['history-filter', 'history-sort', 'history-select', 'history-open', 'history-compare'].map(
    (action) => [action, 'history'],
  ),
  ...['manual-search', 'manual-open', 'manual-close'].map((action) => [action, 'manual']),
  ...['environment-run', 'environment-export', 'environment-repair'].map((action) => [
    action,
    'environment',
  ]),
  ...['spec-state', 'spec-edit', 'spec-save', 'spec-sources'].map((action) => [action, 'spec']),
]);

export function panelCommand(
  args,
  {tab, optimizationActions, manualActions, environmentActions, specActions},
) {
  const target = destinations.get(args.action);
  if (!target) return null;
  if (target === 'history')
    throw Error(lz('项目运行记录控件已移除。', 'Project run history controls have been removed.'));
  const isOptimization = target === 'optimization';
  const isSpec = target === 'spec';
  const page = isOptimization ? 'ppa' : isSpec ? 'spec' : 'history';
  const handle = {
    optimization: optimizationActions,
    manual: manualActions,
    environment: environmentActions,
    spec: specActions,
  }[target];
  if (tab !== page || !handle.current)
    throw Error(
      isOptimization
        ? 'Open Optimization first'
        : isSpec
          ? 'Open Specification first'
          : lz('请先打开配置页', 'Open Configuration first'),
    );
  return () =>
    handle.current(target === 'environment' ? args.action.slice('environment-'.length) : args);
}
