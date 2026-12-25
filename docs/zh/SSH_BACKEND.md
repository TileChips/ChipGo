# ChipGO 通过 SSH 执行数字后端流程

## 用对话选择本次任务的执行位置

可以说“这次用本机跑”或“这次在 SSH 服务器 eda-cloud 上跑”。智能体将执行位置作为任务参数提交，在目标环境探测工具链，并在确认卡中显示执行位置。仅提供别名时优先沿用该主机已保存的目录，否则读取远端账号的主目录并使用其下的 `chipgo`。任务确认后冻结执行位置。

## 在工作台切换内置 ORFS

1. 在运行 ChipGO 的本机准备 Python 和 OpenSSH。在相同账号下配置 OpenSSH 别名，确认该别名能通过已验证的主机密钥建立非交互连接，并能使用 SFTP。
2. 打开**设计工作台 → 配置 → 运行环境自检**。将 **ORFS 执行位置**改为 **SSH 服务器**，填写别名和远端工作目录，例如 `eda-cloud` 和 `/srv/eda/chipgo`。点击**测试连接**，通过后点**保存**。
3. 确认新的后端任务。任务确认会显示执行位置，随后冻结目标。切回**本机**同样对之后确认的任务生效。需要迁移已确认任务时，重新确认任务版本的流程配置。

此入口复用内置 ORFS 的工艺与工具锁。服务器需提供 Python 3.10+、固定的 ORFS 和 Icarus 仿真 Docker 镜像，以及独立 LVS 使用的固定 KLayout 组件。KLayout 默认可放在 `/usr/local/lib/chipmind/klayout` 或远端工作目录的 `desktop/eda/.runtime/toolchain/klayout` 下，也可在非交互 SSH 环境中设置 `CHIPGO_KLAYOUT_ROOT`。连接测试检查这些依赖。服务器安装的是其他版本或站点原生工具链时，可通过下方的脚本适配器注册。

内置 ORFS 云端作业会按进程可用 CPU、Linux cgroup v2 配额和可用内存自动计算并行预算。OpenROAD 和独立 KLayout DRC 均使用此次调用的容器 CPU 预算。全局布局等算法可自行选用物理核。对于 GDSII 不超过 512 KiB 且版图宽、高均不超过 128 µm 的 Nangate45 设计，独立 DRC 最多用 4 线程，以降低小任务的线程调度开销。当 CPU 和内存足以同时执行两组时，超过 512 KiB 的 Nangate45 GDSII 使用两个批次，达到 16 MiB 后按依赖拆成 17 组。CONTACT.3 单独运行，天线组保留全芯片连通性。16 vCPU 最多同时运行 8 组，内存预算会进一步限制并发数。合并前后校验冻结 GDS 和源规则哈希、129 类规则及每组的违例几何。任何一组失败都会终止本轮 DRC。如果报告合并失败，远端本轮验收目录中的 `drc-parts-*` 会保留各组的报告、脚本及输入哈希回执。`drc-groups.json` 记录每组的脚本和报告哈希、耗时及违例数。阶段回执记录分配的 CPU 数，DRC 回执记录线程数和实际执行的规则组数。每个运行独立计算预算。共享服务器可在远端工作目录的 `resource-policy.json` 设置单作业上限，例如 `{"maxCpus":16,"reservedMemoryMiB":4096}`。两个字段均可省略，默认预留内存为总量的 20%，至少 1024 MiB。

同一引擎在远端运行七阶段、独立 DRC/LVS 和门级有向量功耗。TB、激励和宏模型随冻结输入上传。默认回传阶段状态、指标、检查点索引、签核与功耗回执，以及不超过 16 MiB 的最终交付物。独立验收通过后，自动回传该次尝试登记的 GDSII、网表、DEF、ODB、SDC、SPEF 和 LEF，不限单文件大小。其他尝试的大文件按需下载。固定工具链文件按镜像版本、工艺和 SHA-256 存入本机共享缓存，供后续项目及尝试复用。

云端作业的标题栏用两个小圆环显示服务器整体 CPU 和内存占用率。悬停可查看服务器和采样时间。

运行期间，工作台按变化同步阶段回执、指标、已生成的子阶段文件名及最新日志尾部（最多 2 KiB），空闲轮询间隔逐步延长至 20 秒。阶段回执独立于版图导出。布图、布局、CTS 或布线检查点完成后，服务器从 ODB 导出所有已放置实例和走线，以未压缩的分片回传并校验。工作台复用已验证的几何，按视口读取走线，支持缩放、图层切换以及网络和实例定位。

阶段 ODB、RTLIL、布线引导、完整日志、KLayout 检查数据库、预览图和 VCD 保存在远端。可在工作台的**流程 → SSH 远端文件**按路径筛选并下载，或用 `eda_ssh_evidence` 查询和下载。下载中断会保留已收到的数据，再次下载同一文件时续传，完成后校验文件大小与 SHA-256。已回传的结果可离线查看。SSH 中断时可从原任务恢复，更换主机需保留原服务器才能取回原运行文件。

## 自定义站点工具链

一个流程绑定一台允许直接运行 EDA 的 Linux 主机。ChipGO 在本地冻结 RTL、SDC、HEX 和输入清单，服务器上的七个阶段与独立验证器共享本次运行的远端工作区。适用于 Windows、Linux 或 macOS 上可运行源码 Host 的环境。远端需要 Python 3.10+、OpenSSH 的 SFTP 子系统和管理员已配置的工具环境。本地需要 Python 及系统 `ssh`、`sftp`。

## 连接和注册

1. 在运行源码 Host 的同一操作系统账号下配置 OpenSSH。主机别名可以带 User、Port、IdentityFile、ProxyJump。用系统认可的主机指纹初始化 known_hosts。密钥解锁交给 ssh-agent。全程需要能以 BatchMode 建立非交互连接。
2. 复制[示例注册表](../../desktop/examples/flow/registry.json)及其 adapter.py。在 sshTargets.lab 中修改 host、root 和 python。root 为服务器上该账号专用的绝对 POSIX 路径，允许字母、数字、点、下划线、连字符和斜杠。目标目录须可创建，现有目录须归执行账号所有且仅限该账号写入。可选 configFile 为 Host 上由管理员维护的 OpenSSH 配置文件的绝对路径。
3. 设置 Host 环境变量 CHIPGO_FLOW_REGISTRY 为该 JSON 的绝对路径，启动源码 Host。在项目根目录的 chipgo-flow.json 写入 `{"flowProfile":"script-ssh-demo"}`，或通过 task_propose.definition.flowProfile 选择相同 ID。该示例只验证接口，预期结论为 TEST_ONLY。

注册表中的关键绑定如下。以下为已有注册表的节选，完整可运行的 profile 在示例中。

```json
{
  "sshTargets": {
    "lab": {
      "host": "chipgo-eda",
      "root": "/srv/eda/users/engineer/chipgo",
      "python": "/usr/bin/python3"
    }
  }
}
```

生产流程使用 `runtime: "ssh"`、`sshTarget: "lab"`。technology.files 填写**服务器上的路径**，technology.sha256 固定各文件的实际 SHA-256。预检和阶段执行都在服务器核对库与规则文件。PDK 只需安装在服务器上。

每个适配器以 argv 配置 preflight 和 command。预检要检查实际工具版本及运行环境，输出注册版本并用退出码表示结果。站点 wrapper 可在启动 EDA 前初始化 module 和环境变量。注册脚本有两种方式：

- `script` 指向注册表旁的文本包装脚本，确认时冻结其内容。ChipGO 把快照传给服务器，远端 argv 中的 `{script}` 指向对应步骤目录的副本。
- `remoteScript` 指向服务器上已部署的脚本，`scriptSha256` 固定其内容。命令中使用独立参数 `{script}`，远端核对哈希后才会调用。示例绑定为 `"command":["/bin/bash","{script}"]`。工具使用前台模式，由远端监控进程管理其进程组、超时和取消。

## 执行、取证和恢复

阶段探测、修复参数、ROM 输入检查和故障回执见[脚本后端诊断与恢复](ADAPTER_DIAGNOSTICS.md)。

通过 `eda_flow_profiles` 查看目标 ID、工具版本和交接格式。确认合同后运行 `eda_preflight`，再通过现有 `eda_begin → eda_review → eda_advance` 接口推进。SSH 主机的内存由 `eda_resources` 查询。脚本收到的 inputDir、inputManifest、inputs 和 outputDir 都是服务器路径。

本地保存上传前的输入锁。远端在临时目录展开文件，逐项核验哈希后才启用。各步骤在远端交接数据库，回传 result.json、运行与预检日志、被指标或验收引用的报告。独立验证器的 inputs 声明最终需要下载的交付用途，至少包括 layout、netlist、constraints、parasitics。验证器在远端重读交付物，本地验收再核对下载文件、报告哈希、时序角及冻结合同。接口和测量格式见[适配器协议](FLOW_ADAPTERS.md)。

`eda_status({run})` 返回 remoteExecution，含目标、阶段、适配器、作业 ID 和最近的远端状态。连接中断后，在线的本地执行器会自动重连。电脑重启后，对原运行调用 `eda_recover({run,resume:true})`。它接回已审阅并启动的阶段，继续收集结果，无需再建一次尝试。保持原注册账号、主机信任和远端工作目录可用。远端监控程序负责截止时间，本地关机时同样生效。

`eda_cancel({run})` 记录停止意图。离线期间工作台显示等待远端确认。重连后由持有该作业锁的远端监控进程停止对应进程组并出具回执。若管理员移走已登记作业或服务器丢失监控进程且没有终态回执，状态为待核实，需按作业 ID 检查服务器记录。已完成的远端目录供检查点恢复和审计使用，空间保留周期由站点管理。此版本适用同机直接执行，集群队列需另接调度器。

## 验证

在独立测试账号配置好 SSH 后，用 `CHIPGO_TEST_SSH_TARGET` 提供 sshTargets.lab 的 JSON 值，运行 `npm run test:flow-profiles -- --grep script-ssh-demo`。可用 `CHIPGO_TEST_SSH_TECH` 指向仅在服务器存在的测试库。故障测试使用独立的 configFile。Windows 测试机可设 CHIPGO_TEST_SSH_FAULT=recover 或 cancel。恢复测试会终止经会话核对的临时测试 supervisor，远端作业继续运行。
