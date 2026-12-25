# 对话证据与工作台恢复

对话状态与 EDA 验收分别记录。模型轮次结束后，查看物理流程状态和独立验收结论。

## 外部流程

使用 ORFS 创建新的 ChipGO 实现运行。要读取会话工程内的已有报告目录，可调用 `eda_register_external(evidence_dir="rtl2gds")`。要登记尚未绑定的引擎运行，可调用 `eda_register_external(engine_tag="tag")`。重复提交同一登记可复用已有结果，当前 ORFS 绑定保持有效。登记前会核对引擎运行的会话归属。

登记后，工作台可以自行刷新证据。工程可使用 `04_verify/verdict.json` 或根目录下的 `verdict.json`，通过 `overall` 与 `criteria` 汇报结论和细项。细项包含 `criterion`、`status` 与 `detail`。工作台对报告、日志和 JSON 的扫描设有上限，将 ORFS `metrics.json` 中的指标标记为外部估算，缺失值显示为未知。`conditional` 或处于 `open` 的细项仍有待关闭的条件。外部运行采用不同的时钟周期时，工作台会标注与冻结任务的差异。

正式结论按 `04_verify/verdict.json`、根目录的 `verdict.json`、`deliverables/verdict.json` 的顺序读取，独立于 120 条显示上限。细项的 `evidence` 数组可以引用相对于登记目录或工程的文件，解析后的路径须位于登记目录内。建议显式引用最终 `metrics.json` 和 `6_final.gds`。缺少引用时，仅在存在唯一且未归档的指标报告时展示该报告。

可用 `clock_ns`、`corners`、`flow`、`open_items` 和 `waived` 说明外部报告的覆盖范围。工作台逐项显示证据与豁免。内部一致的 `overall: pass` 显示为「外部报告通过」并列出豁免数，`verdictPassed` 保持为空。外部时钟属于原报告，功耗、性能和面积指标卡注明来源，多角最差值保留在原时序项。新对话可按需显式登记已有证据。

## 超时与取消

`eda_configure(timeout=7200)` 保存当前会话后续运行的阶段时限。`eda_begin(..., timeout=7200, recovery_reason="...")` 可为本次运行指定时限。允许 30–86400 秒的整数，设置立即保存并对后续准入生效。

阶段失败后先阅读证据，使用 `eda_review(phase="failure")` 记录评审。评审超时问题后，按任务的 SDC 策略与实测资源情况，使用 `eda_restart` 提交设计、原因及适当的阶段时限。[验收策略](REPAIR_POLICY.md)

已取消、中断或关闭且没有失败记录的运行，可提供恢复原因后创建替代运行。通过验收的运行、原有证据和冻结需求均受到保护。替代运行会创建新的输入快照。需要复用已封存检查点时，按验收策略检查原运行是否可恢复。工作台优先显示执行超时或失败，失败阶段由执行器的下一阶段索引和报告确定。工具自身的退出码用于判断执行结果。

## 导出对话

DSH 以独立的 Zstandard 压缩帧追加轨迹。轨迹读取器在解压总量限制内解码全部帧，尾部损坏时报告错误。
