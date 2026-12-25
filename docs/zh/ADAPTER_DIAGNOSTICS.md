# 脚本后端准入、诊断和恢复

源码 Host 在创建脚本流程运行前执行准入检查。在同一执行账号下，相同冻结配置的并发检查共用一次探测。成功结果可复用 120 秒，失败结果退避 30 秒。失败回执中的 `retryAfterEpoch` 采用 Unix 秒。变动工艺文件或已登记的远端脚本会使缓存失效。可用 `CHIPGO_PROBE_CACHE` 在执行机上指定该账号的缓存目录。

## 站点适配器

使用 `preflight` 和 `command` 参数数组注册工具。`preflight` 校验实际安装并输出预期版本。依赖站点授权的工具可以通过 `licenseProbe` 在阶段启动时检查服务可用性。以下是布线适配器可额外声明的字段。

```json
{
  "licenseProbe": ["{python}", "{script}", "--check-access"],
  "licenseTimeoutSeconds": 120,
  "minimumSeconds": 60,
  "diagnosticLogs": ["route.log", "connectivity.rpt"],
  "diagnosticParsers": {"route.log": "vendor", "connectivity.rpt": "report"},
  "repairParameters": {"REMOVE_FILLERS": {"type": "integer", "min": 0, "max": 1}},
  "probeCommand": ["{python}", "{script}", "--route-probe"]
}
```

`minimumSeconds` 是启动前必须可用的最小时间。API 返回的 `executionSummary.budget` 包含阶段上限、项目截止时间、剩余墙钟、核时和限制来源。项目未设置的预算维度显示为空。远端实际作业的 `steps[].budget` 记录登记时的额度。一次运行的多个适配器共享该阶段截止时间。

站点包装脚本在请求的 `parameters` 对象中接收经验证的参数，并负责将其落实到工具脚本。示例参数用于在 post-route hold ECO 之前移除填充单元，并在输出前重新添加填充单元、连接电源、检查连通性和重新签核。参数归属的阶段及其下游需要重新执行。调用方通过 `eda_repair_policy` 读取当前注册参数，审阅失败证据后通过 `eda_restart` 开始新尝试。可选的布线探针读取同一尝试的已封存 CTS 交接物，在独立目录执行，并通过 result.json 返回指标及其原始报告。相同检查点和参数复用已发布的探针回执。

对导入的含 ROM 网表，可在综合和签核适配器声明 `memoryImages`，例如 `{"hex/weight_l1.hex":"compiled_weight_l1"}`。右侧是工艺文件清单中已固定哈希的**生成该网表时实际使用的存储器文件**。运行时会比较冻结输入与该来源并记录 memory-inputs.json。此项验证映像来源一致。逻辑等价和版图一致性分别按合同验证。LVS 站点脚本可在生成 reference.sp 后、启动检查器前调用 `spice_inputs.validate_reference(reference, libraries)`，在输入中存在未定义子电路时返回文件行号。

## 读取证据

`eda_evidence` 的阶段回执包含首条已登记的工具错误、报告行号、源位置和哈希。通过 `eda_read(evidence_id, offset, limit)` 分段读取同一份日志。包装器和实际工具的退出码分别记录。检查同一候选布线时结合 DEF 几何、详细布线日志和连通性报告。`checkCoverage` 记录由验收证据确认的天线计数覆盖范围。零字节、缺失或不匹配的签核报告无法形成通过结论。
