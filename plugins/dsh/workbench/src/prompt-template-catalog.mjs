// Design inputs and resource limits come from the selected project and task.
export const promptTemplates = [
  {
    id:'rtl',
    zh:{label:'RTL 设计', summary:'实现可综合 RTL 并自检。', prompt:[
      '实现[模块或功能]。对照规格、顶层、源清单和测试，核对端口方向与位宽、时钟域、复位极性、接收条件，把延迟、吞吐和异常处理转成检查项。影响外部行为的歧义先问我。',
      '在工作副本沿用项目 HDL、命名和目录，保持接口和无关逻辑。改协议或加流水级前，说明上下游影响和周期变化。',
      '补充自检，覆盖复位、单次与连续事务、边界值及适用的反压。用独立参考核对输出值和有效周期，编译、仿真并跑已有回归。',
      '交付 RTL、测试和复现命令，列出通过、失败及未验证项，记录首个不匹配的输入、期望值与实测值。',
    ].join('\n\n')},
    en:{label:'RTL design', summary:'Implement synthesizable RTL and self-check it.', prompt:[
      'Implement [module or feature]. Check the spec, top, sources and tests for port directions and widths, clock domains, reset polarity and input acceptance. Define latency, throughput and error checks. Ask about ambiguities affecting behavior.',
      'Use the working copy and project HDL, names and paths. Preserve interfaces and unrelated logic. Explain protocol or pipeline changes and their effects on neighbors and latency first.',
      'Self-check reset, single and back-to-back transfers, boundaries and applicable backpressure. Compare values and valid cycles to an independent reference. Compile, simulate and run regressions.',
      'Deliver RTL, tests, commands, passes, failures and gaps. Record the first failing input, expected and actual values.',
    ].join('\n\n')},
  },
  {
    id:'verification',
    zh:{label:'功能验证', summary:'生成自检用例并复现失败。', prompt:[
      '验证[模块或接口]。对照规格、DUT 顶层、测试台与仿真脚本，核对时钟、复位、握手和响应延迟。列出场景、激励、预期及未定义行为。',
      '自检覆盖复位、首次和连续请求、空闲与边界，按协议补反压、超时和错误响应。用独立断言或记分板检查丢失、重复和乱序。保存随机种子，设定终止条件。',
      '用项目仿真器编译、展开并回归。保留 DUT，先报告最小复现和修改依据。记录首个失败周期、事务、预期、实测和波形。',
      '交付测试台、向量、命令、种子、日志和失败波形，逐场景说明通过、失败或未覆盖的依据。',
    ].join('\n\n')},
    en:{label:'Functional verification', summary:'Build self-checks and reproduce failures.', prompt:[
      'Verify [module or interface]. Check clocks, reset, handshakes and latency against the spec, DUT top, bench and scripts. Map scenarios to stimulus, expected results and undefined behavior.',
      'Self-check reset, first and consecutive requests, idle gaps, limits and applicable backpressure, timeouts and errors. Use independent assertions or a scoreboard for loss, duplicates and reordering. Log seeds and bound each run.',
      'Compile, elaborate and regress with the project simulator. Capture the first failing cycle, transaction, expected and actual values and waveform. Provide a minimal reproducer and rationale before changing RTL.',
      'Deliver the bench, vectors, commands, seeds, logs and failure traces. Document passes, failures and gaps per scenario.',
    ].join('\n\n')},
  },
  {
    id:'implementation',
    zh:{label:'后端实现', summary:'从冻结 RTL 到 GDSII 和物理签核。', prompt:[
      '完成冻结 RTL 到 GDSII 的后端实现和物理签核。读规格、源清单、工艺配置、原始 SDC 和测试台，从项目清单核对顶层、时钟、周期、宏和评测边界。适配评测时另读输入清单、运行参数和 orfs.json。',
      '用 project_prepare 检入，task_source 取快照，将返回的 benchmark 原样填入 task_propose.definition.benchmark。按任务填写 pdk、时序库与角、flowProfile、period、各阶段 timeout、minimum_memory_mib、max_attempts、autopilot_actions，设 execution.mode=physical-only、acceptance=physical-signoff、sdcPolicy=fixed。验收参数缺失先问我。',
      '待任务确认，用 eda_config_check 检查，再将 design 和确认的资源传给 eda_begin。按回执推进综合、布图、布局、CTS、布线和提取后 STA。用代表性负载的 VCD/SAIF 分析功耗，独立跑 DRC 和工艺支持的原生 LVS。只做报告支持的物理修复，保持 RTL、宏和 SDC。',
      '交付 GDSII、网表、DEF、SDC、SPEF 及路径，报告 setup/hold 最差裕量、功耗与场景、DRC/LVS、各阶段耗时，注明缺报告、未跑及失败项。',
    ].join('\n\n')},
    en:{label:'Physical implementation', summary:'Take frozen RTL through GDSII and signoff.', prompt:[
      'Complete frozen RTL-to-GDSII implementation and physical signoff. Read specs, sources, process settings, original SDC and tests. Verify top, clocks, periods, macros and scope from manifests. For benchmarks include evaluation inputs, run parameters and orfs.json.',
      'Run project_prepare and task_source. Copy benchmark unchanged into task_propose.definition.benchmark. Set pdk, library and corner, flowProfile, period, per-stage timeout, minimum_memory_mib, max_attempts, autopilot_actions, execution.mode=physical-only, acceptance=physical-signoff and sdcPolicy=fixed. Ask for missing acceptance inputs.',
      'After confirmation run eda_config_check. Pass design and confirmed resources to eda_begin. Follow receipts through synthesis, floorplan, placement, CTS, routing and extracted STA. Use representative VCD/SAIF for power. Run independent DRC and native LVS where supported. Fix only reported physical issues. Preserve RTL, macros and SDC.',
      'Deliver GDSII, netlist, DEF, SDC, SPEF and paths. Report worst setup/hold slack, workload and power, DRC/LVS, stage times, missing reports, skipped checks and failures.',
    ].join('\n\n')},
  },
  {
    id:'timing',
    zh:{label:'时序分析', summary:'定位最差路径，复核 setup 和 hold。', prompt:[
      '分析[运行或阶段]的限频和保持违例。读网表、SDC、库与角、时钟树、SPEF 和 STA 报告，记录阶段、周期、setup/hold WNS、TNS 和违例端点数。',
      '检查主时钟和生成时钟、I/O 延迟、例外与未约束端点。分时钟域和路径组列最差路径的起终点、级数、单元与线延迟、偏斜，判断逻辑、扇出、布线或约束成因。缺寄生或时钟树证据时限定结论。',
      '按影响排序建议。获准后在工作副本每次只改一项有依据的物理参数，保持 RTL 和 SDC，同角、库、周期和提取阶段复测 setup/hold。',
      '交付路径摘录、报告位置和前后指标，列出剩余违例组、未覆盖角及所需证据。',
    ].join('\n\n')},
    en:{label:'Timing analysis', summary:'Trace critical paths and recheck setup and hold.', prompt:[
      'Find frequency limits and hold failures in [run or stage]. Read the netlist, SDC, libraries, corners, clock tree, SPEF and STA reports. Record stage, period, setup/hold WNS, TNS and failing endpoints.',
      'Check primary and generated clocks, I/O delays, exceptions and unconstrained endpoints. For each domain and group, give worst path endpoints, depth, cell and net delays and skew. Attribute causes to logic, fanout, routing or constraints. Flag missing parasitics or tree data.',
      'Rank fixes. If authorized, test one supported physical change at a time in the working copy. Preserve RTL and SDC. Recheck setup and hold at the same corner, library, period and extraction stage.',
      'Deliver path excerpts, report paths, before/after metrics, remaining failing groups, untested corners and missing evidence.',
    ].join('\n\n')},
  },
  {
    id:'power',
    zh:{label:'功耗分析', summary:'核对 VCD/SAIF 标注并分解功耗。', prompt:[
      '分析[工作场景]的有向量功耗。读规格、顶层、时钟、复位、测试台与功耗配置，明确事务、负载和空闲比例，记录网表或 ODB、阶段、SDC、库与角。',
      '核查 VCD/SAIF 来源、顶层实例、时间单位与窗口。缺活动时按协议补自检，驱动复位和代表性事务，验证输出后导出 DUT 活动。分开复位、预热与稳态，保存命令、种子和起止时间。',
      '在对应实现核对层级、时钟与标注覆盖，列出未映射信号和默认翻转率。覆盖不足先查路径与信号名并复跑。仅凭有效标注和报告给出结果。',
      '列出测试台、活动、映射及报告路径，注明场景、单位、内部、开关、漏电和总功耗。比较时固定负载、窗口、周期、库与角，说明证据缺口。',
    ].join('\n\n')},
    en:{label:'Power analysis', summary:'Check VCD/SAIF coverage and break down power.', prompt:[
      'Analyze vector-based power for [scenario]. Read the spec, RTL top, clocks, reset, bench and power settings. Define transactions, load and idle ratio. Record netlist or ODB, stage, SDC, libraries and corner.',
      'Check VCD/SAIF origin, instance, time units and window. If needed, self-check reset and representative protocol traffic before exporting DUT activity. Separate reset, warmup and steady state. Save commands, seeds and time bounds.',
      'Check hierarchy, clocks and annotation coverage on that implementation. List unmapped signals and default toggle rates. Correct names and paths and rerun poor coverage. Require valid annotation and a report before quoting power.',
      'Give bench, activity, mapping and report paths, scenario, units, internal, switching, leakage and total power. Match load, window, period, library and corner across runs. State gaps.',
    ].join('\n\n')},
  },
];
