## ChipGO v0.1.0

ChipGO 是面向数字芯片设计的桌面智能体。你可以在工作台中确认 RTL 工程的时钟目标、工艺和允许修改的范围，在本机或通过 SSH 运行综合、布局布线和物理验证，并从版图追溯关键路径与对应报告。

### 版本亮点

- **并行设计审查**。主智能体可委派最多三个只读子智能体，分别审查 RTL、时序、物理验证结果或功耗、性能与面积（PPA）。主智能体负责修改和验收。
- **检查点优化**。从已验证的检查点启动实验，对比各次运行的时序、面积和功耗，再选择新的设计基线。
- **项目级工具链**。可按项目选择 OpenROAD Flow Scripts（ORFS）工具链。内置流程支持 Nangate45、SKY130HD 和 GF180MCU-C，仿真环境提供 Verilator 5.040 和 Icarus Verilog 13.0。
- **多种 SRAM 宏验证**。版图与电路一致性检查（LVS）可在同一设计中比对多种 SRAM 宏，并随签核产物保存拓扑比对记录。

### 安装与首次运行

支持搭载 Apple 芯片的 Mac、Windows 11 x64 和 Ubuntu 26.04 LTS Desktop x64。请按[安装指南](https://github.com/TileChips/ChipGO/blob/v0.1.0/README.zh.md#安装)执行一行命令，或下载对应安装包并核对 SHA-256。

首次启动需联网配置 EDA 工具链。在「工作台 → 配置」运行「运行环境自检」，通过后即可打开内置的 PicoRV32 示例。

### 签名与校验

macOS 应用采用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包未做平台签名。系统可能提示无法验证发布者或阻止启动。一行安装命令会验证发行清单的 Ed25519 签名、文件大小及 SHA-256。详见[校验与测试记录](https://github.com/TileChips/ChipGO/blob/v0.1.0/docs/zh/VALIDATION-0.1.0.md)。
