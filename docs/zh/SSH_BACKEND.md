# SSH 远程执行

远端执行使用一个已配置的 Linux 账户。先在运行 ChipGO 的电脑上配置 OpenSSH 别名并核对服务器主机密钥。该账户需要可用的 `ssh` 和 `sftp` 客户端。确认 `ssh -o BatchMode=yes eda-cloud true` 能在无需交互的情况下返回成功，其中 `eda-cloud` 为你的别名。

## 内置 ORFS 流程

1. 远端需要 Python 3.11 及以上版本、Docker 和锁定的 EDA 镜像。Ubuntu Server 可使用[部署脚本](../../toolchain/cloud/README.md)。为运行账户准备独立、可写的工作目录。
2. 在工作台的运行环境检查中选择 SSH 服务器，输入别名和远端绝对路径（例如 `/srv/eda/chipgo`），测试后保存。也可在对话中指定主机。未指定目录时优先使用已保存的目录，否则使用远端账户主目录下的 `chipgo`。
3. 确认任务时核对执行位置。切换目标只影响新任务。迁移已有任务需要重新确认执行配置。

远端执行全部七个阶段、独立 DRC、工艺支持的原生 LVS 和功耗分析。提供负载时使用门级活动数据，未提供负载的原生物理工程使用无向量估算。任务输入按冻结清单上传。状态、指标和检查点索引会回传，验收通过后自动取回已登记的最终交付物。中间数据库、完整日志和波形可通过「流程 → SSH 远程文件」或 `eda_ssh_evidence` 按需下载。中断后可继续传输，下载完成后检查大小与 SHA-256。

在同一本地运行环境中，使用相同 SSH 别名的作业最多同时执行两路 SFTP 传输，同一时间只预取一份版图。传输采用独立连接，沿用所选主机的身份验证和主机密钥检查，为查询状态和取消作业保留控制通道。

已提交的内置 ORFS 操作遇到 SSH 超时后，本地桥接进程会退避重连，远端工具仍按原定时限运行。若提交回执丢失，先按原请求标识查询。收到回执后只重试文件同步。桥接进程意外退出时，所属会话可对符合条件、已确认且由模型监督的任务自动调用 `eda_recover({run,resume:true})`。恢复只接回原请求。暂停、取消和待确认的任务不会自动推进。认证或主机密钥异常需先解决连接问题。可用 `eda_status` 和 `eda_operation` 核实当前阶段和回执。

在共享主机上，可用远端工作目录下的 `resource-policy.json` 限制每个作业的资源，例如 `{"maxCpus":16,"reservedMemoryMiB":4096}`。

## 自定义站点工具链

自定义流程在指定主机直接执行。服务器需提供 Python、OpenSSH SFTP 和已配置的工具。流程与验收器共享同一运行的工作目录。

### 连接和注册

1. 在运行源码 Host 的同一操作系统账号下配置 OpenSSH。主机别名可以带 `User`、`Port`、`IdentityFile`、`ProxyJump`。用系统认可的主机指纹初始化 `known_hosts`。密钥解锁交给 `ssh-agent`。全程需要能以 `BatchMode` 建立非交互连接。
2. 复制[示例注册表](../../desktop/examples/flow/registry.json)及其 `adapter.py`。在 `sshTargets.lab` 中修改 `host`、`root` 和 `python`。`root` 为服务器上该账号专用的绝对 POSIX 路径，允许字母、数字、点、下划线、连字符和斜杠。目标目录须可创建，现有目录须归执行账号所有且仅限该账号写入。可选 `configFile` 为 Host 上由管理员维护的 OpenSSH 配置文件的绝对路径。
3. 设置 Host 环境变量 `CHIPGO_FLOW_REGISTRY` 为该 JSON 的绝对路径，启动源码 Host。在项目根目录的 `chipgo-flow.json` 写入 `{"flowProfile":"script-ssh-demo"}`，或通过 `task_propose.definition.flowProfile` 选择相同 ID。该示例只验证接口，预期结论为 `TEST_ONLY`。

以下片段展示注册表中的目标配置。完整流程见示例注册表。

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

生产流程使用 `runtime: "ssh"`、`sshTarget: "lab"`。`technology.files` 填写**服务器上的路径**，`technology.sha256` 固定各文件的实际 SHA-256。预检和阶段执行都在服务器核对库与规则文件。PDK 只需安装在服务器上。

适配器通过参数数组配置 `preflight` 和 `command`。预检核对工具版本和运行环境，输出版本号并用退出码表示结果。可以用包装脚本加载环境模块并设置变量。注册时可选本地脚本或远端脚本。

- `script` 指向注册表旁的文本包装脚本，确认时冻结其内容。ChipGO 把快照传给服务器，远端参数中的 `{script}` 指向对应步骤目录的副本。
- `remoteScript` 指向服务器上已部署的脚本，`scriptSha256` 固定其内容。命令中使用独立参数 `{script}`，远端核对哈希后才会调用。示例绑定为 `"command":["/bin/bash","{script}"]`。工具使用前台模式，由远端监控进程管理其进程组、超时和取消。

## 执行、下载报告与恢复

阶段探测、修复参数、ROM 输入检查和故障回执见[脚本后端诊断与恢复](FLOW_ADAPTERS.md#diagnostics)。

通过 `eda_flow_profiles` 查看目标 ID、工具版本和交接格式。确认任务后运行 `eda_preflight`，再通过现有 `eda_begin → eda_review → eda_advance` 接口推进。SSH 主机的内存由 `eda_resources` 查询。脚本收到的 `inputDir`、`inputManifest`、`inputs` 和 `outputDir` 都是服务器路径。

本地保存上传前的输入锁。远端在临时目录展开文件，逐项核验哈希后才启用。各步骤在远端交接数据库，回传 `result.json`、运行与预检日志、被指标或验收引用的报告。独立验证器的 `inputs` 声明最终需要下载的交付用途，至少包括 `layout`、`netlist`、`constraints`、`parasitics`。验证器在远端重读交付物，本地验收再核对下载文件、报告哈希、时序角及冻结的任务契约。接口和测量格式见[适配器协议](FLOW_ADAPTERS.md)。

`eda_status({run})` 返回 `remoteExecution`，含目标、阶段、适配器、作业 ID 和最近的远端状态。连接中断后，在线的本地执行器会自动重连。电脑重启后，对原运行调用 `eda_recover({run,resume:true})`。它接回已审阅并启动的阶段，继续收集结果，无需再建一次尝试。保持原注册账号、主机信任和远端工作目录可用。远端监控程序负责截止时间，本地关机时同样生效。

`eda_cancel({run})` 记录停止意图。离线期间工作台显示等待远端确认。重连后由持有该作业锁的远端监控进程停止对应进程组并出具回执。若管理员移走已登记作业或服务器丢失监控进程且没有终态回执，状态为待核实，需按作业 ID 检查服务器记录。已完成的远端目录供检查点恢复和审计使用，空间保留周期由站点管理。远端作业在单机直接执行，集群队列需另接调度器。
