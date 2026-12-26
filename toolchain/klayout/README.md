# Independent LVS runtime / 独立 LVS 运行时

ChipGO uses the KLayout build pinned in the LVS runtime lock. It is based
on KLayout 0.30.12, commit `e71272c3b178105bd2a2f25af54673a7af7ed60d`, with
`batched-parent-connections.patch`. The patch groups parent cluster updates so
`LayoutToNetlist::link_nets` can reuse its connection traversal. LVS still
performs device extraction, circuit comparison, and must-connect checks.
[LVS runtime lock](../../engine/chipgo_engine/lvs/klayout-lock.json)

ChipGO 的 LVS 使用运行时锁文件指定的 KLayout 构建。该构建基于上述提交，
通过补丁批量更新父级连接，减少重复扫描。晶体管提取、电路比对和 must-connect
检查仍然生效。[LVS 运行时锁文件](../../engine/chipgo_engine/lvs/klayout-lock.json)

Build on Ubuntu with a C++ compiler, Ruby/Python development headers and Qt5
development packages (`ruby-dev python3-dev qttools5-dev libqt5svg5-dev
qtmultimedia5-dev`). Run `bash build.sh /absolute/new/build-directory`.
Build output is `bin-release`. The executable, libraries, plugins and symlinks
are pinned in `engine/chipgo_engine/lvs/klayout-lock.json`. Place the pinned bundle in
`desktop/eda/.runtime/toolchain/klayout` or set `CHIPGO_KLAYOUT_ROOT` to its
directory. A different build
requires an explicit lock update and new regression evidence. Never silently
replace a binary used by an active run.

For an independent timing diagnostic, add `profile` as the second argument.
This additionally applies `diagnostic-timers.patch`, which emits KLayout's
wall/CPU/memory timers for connection extraction, soft and implicit/explicit
merging, simplification, circuit comparison and LVS database writing at `-d 21`.
Existing KLayout timers cover GDS/CDL reads and device extraction. Keep this
diagnostic bundle separate from the production bundle and record its hashes.

Ubuntu 构建依赖与命令见上。锁文件记录二进制、库、插件及链接哈希。
将固定产物放到 `desktop/eda/.runtime/toolchain/klayout`，或通过
`CHIPGO_KLAYOUT_ROOT` 指定产物目录。重新构建必须显式更新锁文件并重新回归，
不得替换正在执行实验的工具。哈希锁不保证跨编译器或跨系统逐字节可复现。

独立计时诊断可在构建命令末尾增加 `profile`，应用额外的计时补丁。`-d 21`
输出连接提取、连接合并、简化、比对和数据库写出的墙钟、CPU 与内存数据，
读取与器件提取沿用 KLayout 自带计时。诊断产物应单独保存并记录哈希，
不得替换正式实验已冻结的工具。

KLayout is GPL-licensed. This directory contains the upstream license and
copyright notices, plus patches under the upstream license. The third-party
notices identify the sources for the distributed runtime.
[Third-party notices](../../docs/THIRD_PARTY_NOTICES.md)

KLayout 使用 GPL 许可。本目录保留上游许可证和版权声明，补丁遵循上游许可。
发行运行时的源码信息见[第三方声明](../../docs/THIRD_PARTY_NOTICES.md)。
