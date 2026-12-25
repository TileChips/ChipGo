const retiredPresets = ['chat', 'ptc', 'minimal', 'cordis'];
const defaultPreset = 'standard';

const modes = {
  'chipgo-frontend': {
    zh: ['前端设计', '将规格落实为 RTL、测试台与断言，并通过功能验证检查行为。'],
    en: ['Front-end Design', 'Turn specifications into RTL, testbenches, and assertions, then verify behavior.'],
    usage: {
      zh:'指定 RTL 模块、接口、复位行为与验收用例。交付修改的源文件和真实回归结果。',
      en:'Specify the RTL module, interfaces, reset behavior, and test cases. Deliver the revised sources and observed regression results.',
    },
  },
  'chipgo-backend': {
    zh: ['后端实现', '从已确认的 RTL 和约束推进综合、布局布线、时序分析及独立物理验收。'],
    en: ['Back-end Implementation', 'Take confirmed RTL and constraints through synthesis, physical implementation, timing analysis, and independent acceptance.'],
    usage: {
      zh:'指定 RTL 顶层、时钟、约束和验收目标。查看各阶段证据及最终版图产物。',
      en:'Specify the RTL top, clock, constraints, and acceptance targets. Review the stage evidence and final layout artifacts.',
    },
  },
  'chipgo-closure': {
    zh: ['优化收敛', '以同一会话的实现为基线，调整实现参数并对比时序、功耗、面积与违例。'],
    en: ['Optimization & Closure', 'Tune implementation parameters against the session baseline and compare timing, power, area, and violations.'],
    usage: {
      zh:'说明收敛目标和不可退化的指标。从当前会话的基线和兼容检查点出发，比较每次尝试的结果。',
      en:'Name the closure target and metrics to protect. Compare each attempt against the baseline in this conversation using compatible checkpoints.',
    },
  },
};

function modePresetRows() {
  return Object.entries(modes).map(([id, mode], index) => ({
    id: `preset-${id}`,
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id,
      order: index + 2,
      plugins: [
        {id:'persona', name:'@deepseek-ai/dsh-persona', config:{
          prefix:`Your selected mode is ${mode.en[0]}.`,
        }},
        {id:'agent-instructions', name:'@deepseek-ai/dsh-agent-instructions', config:{maxBytes:65536}},
        {id:'time-context', name:'@deepseek-ai/dsh-time-context'},
        {id:'tool-ask-user', name:'@deepseek-ai/dsh-tool-ask-user'},
        {id:'tool-todo', name:'@deepseek-ai/dsh-tool-todo', config:{allowParallelInProgress:true}},
        {id:'tool-subagent-control', name:'@deepseek-ai/dsh-tool-subagent-control', config:{interrupt:false}},
        {id:'tool-subagent', name:'@deepseek-ai/dsh-tool-subagent', config:{provider:'spawn',toolName:'subagent',modelSelection:true,modelDiscovery:true}},
        {id:'tool-subagent-fork', name:'@deepseek-ai/dsh-tool-subagent', config:{provider:'fork',toolName:'subagent_fork'}},
        {id:'compaction', name:'cordis:group', group:true, isolate:{compaction:true}, config:[
          {id:'compaction-basic', name:'@deepseek-ai/dsh-compaction-basic'},
          {id:'command-compact', name:'@deepseek-ai/dsh-command-compact'},
        ]},
        {id:'skill-filesystem', name:'@deepseek-ai/dsh-skill-filesystem'},
        {id:'tool-skill', name:'@deepseek-ai/dsh-tool-skill'},
        {id:'present', name:'@deepseek-ai/dsh-tool-present'},
      ],
    },
  }));
}

function canonicalPreset(id) {
  if (retiredPresets.includes(id)) return defaultPreset;
  const current = typeof id === 'string' ? id.replace(/^chipmind-/, 'chipgo-') : id;
  return Object.hasOwn(modes, current) ? current : id;
}
module.exports = {modes, modePresetRows, retiredPresets, canonicalPreset, defaultPreset};
