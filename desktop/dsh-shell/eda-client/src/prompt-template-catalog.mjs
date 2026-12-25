// The project and task requirements supply the design, constraints, and run budget.
export const promptTemplates = [
  {
    id:'rtl',
    zh:{label:'RTL 设计', summary:'从接口规格到可综合 RTL 和自检结果。', prompt:[
      "请在当前工程实现[模块或功能]。先读功能规格、顶层 RTL、源文件清单和已有测试，确认端口方向、位宽、时钟域、复位极性，以及输入在什么条件下被接收。把规格里的延迟、吞吐和异常处理要求列成可验证的条件；遇到会改变外部行为的歧义，先与我确认。",
      "在工作副本中实现设计，沿用项目的 HDL、命名和目录结构。保持已有接口和无关模块的行为；如果需要改变协议或增加流水级，先说明它对上游、下游和周期延迟的影响。",
      "编写自检测试台或扩展现有用例，覆盖复位、一次正常事务、连续事务以及数据边界；有握手时覆盖反压。用独立参考结果检查输出值和有效周期。运行项目的编译、仿真和已有回归，失败时保存第一个不匹配的输入、期望值和实际值。",
      "交付修改的 RTL 和测试文件、复现命令、实际通过及失败的检查，以及仍待验证的规格项。",
    ].join('\n\n')},
    en:{label:'RTL design', summary:'Build synthesizable RTL from the interface specification and report self-check results.', prompt:[
      "Implement [module or feature] in the current project. Read the functional specification, top-level RTL, source list, and existing tests. Establish port directions and widths, clock domains, reset polarity, and the condition for accepting input. Turn latency, throughput, and error-handling requirements into checks. Ask me to resolve ambiguities that change external behavior.",
      "Work in the project copy and follow its HDL, naming, and directory conventions. Preserve existing interfaces and unrelated behavior. Before changing the protocol or adding a pipeline stage, explain the impact on upstream and downstream blocks and on latency in cycles.",
      "Extend the existing tests or write a self-checking testbench for reset, a single transaction, back-to-back transactions, and data boundaries. Exercise backpressure on handshaked interfaces. Check output values and valid cycles against an independent reference. Compile, simulate, and run existing regressions. Capture the first failing input, expected value, and observed value.",
      "Deliver the changed RTL and tests, reproduction commands, observed pass/fail results, and requirements still awaiting verification.",
    ].join('\n\n')},
  },
  {
    id:'verification',
    zh:{label:'功能验证', summary:'把规格转成激励、检查点和可复现的回归。', prompt:[
      "请为当前工程的[模块或接口]完成功能验证。先读规格、DUT 顶层、现有测试台和仿真脚本，核对时钟、复位、握手和返回延迟。按规格整理“场景、激励、期望结果”，注明尚未定义的行为。",
      "编写可重复运行的自检测试台。先覆盖复位和首笔有效事务，再覆盖连续请求、空闲间隔、边界值；按协议加入反压、超时或错误响应。用断言或记分板独立计算期望值，检查丢失、重复和乱序。随机用例记录种子，并设置结束条件。",
      "用项目现有仿真器完成编译、展开和回归。发生不匹配时，保存首个失败周期、事务、期望值和实测值，并导出对应波形。保留 DUT 原始行为；需要改 RTL 时，先提交最小复现和修改依据。",
      "交付测试台、测试向量、运行命令、种子、日志和失败波形。逐项标出通过、失败和未覆盖场景，用实际检查结果说明覆盖范围。",
    ].join('\n\n')},
    en:{label:'Functional verification', summary:'Turn the specification into stimulus, checks, and a reproducible regression.', prompt:[
      "Verify [module or interface] in the current project. Read the specification, DUT top, testbench, and simulation scripts. Confirm clocks, reset, handshakes, and response latency. Map each scenario to stimulus and expected results, and identify unspecified behavior.",
      "Write a reproducible self-checking testbench. Start with reset and the first valid transaction, then exercise back-to-back requests, idle gaps, and boundary values. Add backpressure, timeouts, or error responses where the protocol defines them. Use assertions or a scoreboard to compute expected values independently of the DUT. Check for dropped, duplicated, and out-of-order transactions. Record random seeds and define an end condition.",
      "Compile, elaborate, and run the regression with the project simulator. For the first mismatch, record the cycle, transaction, and expected and observed values, and export the corresponding waveform. Preserve DUT behavior. Submit a minimal reproducer and rationale before making an RTL fix.",
      "Deliver the testbench, vectors, commands, seeds, logs, and failing waveforms. Mark each scenario as passed, failed, or uncovered and explain the coverage achieved using the actual check results.",
    ].join('\n\n')},
  },
  {
    id:'implementation',
    zh:{label:'后端实现', summary:'按当前工程的约束完成冻结 RTL 到 GDSII。', prompt:[
      "请在当前工程完成冻结 RTL 到 GDSII 的后端实现和物理签核。先读项目规格、源文件清单、工艺配置、原始 SDC 和已有测试台。有 Benchmark 适配工程时读取 评测输入清单、运行参数清单和 orfs.json，核对顶层、时钟、周期、宏和评测边界；其他工程从自身清单取得这些值。",
      "通过 project_prepare 检入工程，用 task_source 取得快照，在 task_propose.definition.benchmark 中原样引用返回的对象。提案按本轮要求填写 pdk、时序库和角、flowProfile、period、每阶段 timeout、minimum_memory_mib、max_attempts 和 autopilot_actions，明确 execution.mode=physical-only、acceptance=physical-signoff、sdcPolicy=fixed。缺少决定验收条件的参数时先确认。",
      "等待任务确认。用 eda_config_check 检查配置，再把项目的 design 对象和已确认资源传给 eda_begin。按回执推进综合、布图、布局、CTS、布线和提取后 STA。用代表性工作负载的 VCD/SAIF 做功耗分析，再运行对应工艺的独立 DRC/LVS。仅根据报告实施物理修复，保持冻结 RTL、宏和 SDC。",
      "交付 GDSII、网表、DEF、SDC、SPEF 及其路径，列出 setup/hold 最差裕量、功耗和活动场景、DRC/LVS 结果及各阶段耗时。缺报告、未运行或失败的项目逐项说明。",
    ].join('\n\n')},
    en:{label:'Physical implementation', summary:'Take frozen RTL through GDSII under the project constraints.', prompt:[
      "Complete frozen RTL-to-GDSII implementation and physical signoff for the current project. Read the specification, source list, process configuration, original SDC, and testbench. If the project has a Benchmark adaptation, read the evaluation manifest, run inputs, and orfs.json to verify the top module, clocks, periods, macros, and evaluation boundary. For other projects, obtain these values from the project's own manifests.",
      "Run project_prepare for backend intake. Take a snapshot with task_source and copy its benchmark object unchanged into task_propose.definition.benchmark. Set pdk, timing library and corner, flowProfile, period, per-stage timeout, minimum_memory_mib, max_attempts, and autopilot_actions from the current task requirements. Specify execution.mode=physical-only, acceptance=physical-signoff, and sdcPolicy=fixed. If a parameter determines acceptance and its value is missing, confirm it before proceeding.",
      "Wait for task confirmation. Validate the configuration with eda_config_check, then pass the project's design object and confirmed resources to eda_begin. Follow stage receipts through synthesis, floorplan, placement, CTS, routing, and extracted STA. Analyze power with representative VCD/SAIF activity and run independent DRC/LVS for the target process. Base physical repairs on reports and preserve frozen RTL, macros, and SDC.",
      "Deliver the GDSII, netlist, DEF, SDC, and SPEF files and list the path to each. Report worst setup/hold slack, power and workload, DRC/LVS results, and stage runtimes. Explain each missing report, check that did not run, and failed check.",
    ].join('\n\n')},
  },
  {
    id:'timing',
    zh:{label:'时序分析', summary:'定位 setup/hold 违例，在相同条件下验证修复。', prompt:[
      "请分析当前工程[运行或阶段]的时序，找出限制频率或造成保持违例的路径。先读实际使用的网表、SDC、时序库和分析角、时钟树状态、SPEF 及 STA 报告，记录基线的阶段、周期、setup/hold WNS、TNS 和违例端点数。",
      "检查时钟定义、生成时钟、输入输出延迟、例外路径和未约束端点。按时钟域和路径组列出最差路径的起终点、逻辑级数、单元延迟、线延迟和时钟偏斜，说明主因属于逻辑、扇出、布线还是约束。缺少寄生或时钟树证据时说明可判断的范围。",
      "按影响排序提出修复建议。若任务允许修复，在工作副本中每次只验证一项有依据的物理改动，保留冻结 RTL 和固定 SDC，在相同角、库、周期和提取阶段重跑 STA，同时复查 setup 和 hold。",
      "交付最差路径摘录、报告路径及改动前后指标，标明仍有违例的路径组、未覆盖的角和下一项需要的证据。",
    ].join('\n\n')},
    en:{label:'Timing analysis', summary:'Locate setup/hold violations and verify fixes under the same conditions.', prompt:[
      "Analyze timing in the current project for [run or stage] and identify paths limiting frequency or violating hold. Read the actual netlist, SDC, timing library and corner, clock-tree state, SPEF, and STA reports. Record the baseline stage, period, setup/hold WNS and TNS, and failing endpoint counts.",
      "Check clocks, generated clocks, I/O delays, exceptions, and unconstrained endpoints. For the worst path in each relevant group and clock domain, give startpoint, endpoint, logic depth, cell and net delays, and skew. Explain whether logic, fanout, routing, or constraints dominate the delay or violation. If parasitic or clock-tree evidence is missing, state which conclusions the available evidence supports.",
      "Rank fixes by impact. If repairs are in scope, test one evidence-backed physical change at a time in the work copy. Preserve frozen RTL and fixed SDC. Rerun STA at the same corner, library, period, and extraction stage, checking both setup and hold.",
      "Deliver excerpts from the worst paths, the report paths, and metrics before and after the change. Identify path groups with remaining violations, corners that were not covered, and the next piece of evidence needed.",
    ].join('\n\n')},
  },
  {
    id:'power',
    zh:{label:'功耗分析', summary:'从实际工作负载生成 VCD/SAIF，核对活动标注。', prompt:[
      "请对当前项目的[工作场景]进行有向量功耗分析。先读功能规格、RTL 顶层、时钟与复位定义、测试台及功耗配置，明确这次要模拟的事务、有效负载和空闲比例。记录目标网表或 ODB、实现阶段、SDC、工艺库和分析角。",
      "已有 VCD/SAIF 时检查其来源、顶层实例、时间单位和采样窗口。缺少可用活动文件时，根据接口协议编写或改造自检测试台，驱动复位和代表性事务，验证输出后导出 DUT 活动。将复位、预热与稳态窗口分开，保存仿真命令、种子和起止时间。",
      "在对应实现上载入波形，核对层级映射、时钟活动和标注覆盖；列出无法映射的信号以及工具采用默认翻转率的部分。如覆盖不足，先查实例路径和信号名并复跑。只有获得有效标注和功耗报告后，才给出该场景的有向量结果。",
      "交付测试台、VCD/SAIF、映射与功耗报告路径，给出内部、开关、漏电及总功耗，注明单位和适用场景。比较不同运行时固定工作负载、采样窗口、周期、库和角，并列出尚缺的证据。",
    ].join('\n\n')},
    en:{label:'Power analysis', summary:'Generate VCD/SAIF from the workload and verify activity annotation.', prompt:[
      "Analyze vector-based power for [workload] in the current project. Read the functional specification, RTL top, clock and reset definitions, testbench, and power configuration. Define the transactions, payload, and idle fraction. Record the target netlist or ODB, implementation stage, SDC, process library, and analysis corner.",
      "For existing VCD/SAIF, verify the source, DUT instance, time unit, and capture window. If no usable activity file is available, write or adapt a self-checking testbench that follows the interface protocol. Drive reset and representative transactions, verify the outputs, then export DUT activity. Separate the reset, warm-up, and steady-state windows. Save the simulation command, seed, and start and end times.",
      "Load activity on the matching implementation. Verify hierarchy mapping, clock activity, and annotation coverage. Identify unmapped signals and where the tool used a default toggle rate. If coverage is insufficient, check instance paths and signal names and rerun. Report a vector-based result only with verified annotation and a power report.",
      "Deliver the testbench and VCD/SAIF files, and give the paths to the mapping and power reports. Report internal, switching, leakage, and total power with units and the workload to which the results apply. For comparisons, match workload, capture window, period, library, and corner. List missing evidence.",
    ].join('\n\n')},
  },
];
