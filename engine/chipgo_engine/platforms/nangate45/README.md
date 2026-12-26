# Nangate45

| Setting | Value |
| --- | --- |
| Flow profile | `orfs` |
| Cell library | `NangateOpenCellLibrary` |
| Liberty | `lib/NangateOpenCellLibrary_typical.lib` |
| Routing | `metal2-metal10` |
| DRC | `drc/FreePDK45.lydrc` |
| LVS | `platforms/nangate45/FreePDK45.lvs` |

[Platform settings](platform.json) · [Asset checksums](lock.json) · [Shared image](../../orfs-lock.json)

The pinned ORFS image supplies DRC and CDL. The local FreePDK45 LVS deck runs with the pinned KLayout bundle.

Run from the repository root in the configured Linux environment.

```sh
CHIPGO_ORFS_PROFILE=orfs python3 engine/chipgo_engine/doctor.py --managed-setup
```

## Nangate45 LVS connectivity

The ORFS image is pinned by `../../orfs-lock.json`.
`lock.json` records the extraction deck revision and the library GDS used to
qualify the model. KLayout's binary/plugin bundle remains separately pinned.

The library's `TAPCELL_X1` is a `CORE WELLTAP` in its LEF. Its GDS has ACTIVE,
CONTACT and metal1 supply spurs, but no NPLUS/PPLUS polygons. An extractor that
recognizes only `active & well & implant` misses these contacts. In particular,
an ORFS log saying “0 tapcells” does not mean zero well contacts: row endcaps
can use this same physical master.

The deck recognizes unimplanted active **only in `TAPCELL_X1`**, excluding poly
and implanted active. It connects that existing active through actual contacts
and metal1; it does not create contacts, change the GDS file, or force a supply
connection. Layers 10001–10003 exist only in the in-memory extraction layout.
Inputs already using those reserved layers are rejected.

Well labels are local to their physical polygons. They provide the names for
cell-level must-connect rules without `connect_global` shorting disconnected
well islands. Circuit/device/port comparison and unresolved must-connect checks
remain required. A geometry count alone cannot certify instance connectivity.

Run the physical regression in the pinned Linux tool container.

```sh
CHIPGO_LVS_INTEGRATION=1 python3 engine/chipgo_engine/tests/test_lvs_connectivity.py
```

It uses the real library inverter and tap cell, with a connected positive case
and isolated-well, missing-contact, tap-power-open, signal-open, short, wrong
label and missing-definition negatives. Original input hashes must not change.
`connectivity_error` and `reference_error` are deterministic failures, not
transient process faults eligible for an unchanged retry.

To test the full SRAM fallback, supply the real Coral 512×128 macro GDS and CDL
as `coral_itcm_fastbbox.gds` and `coral_itcm_fastbbox.cdl` in one directory.

```sh
CHIPGO_LVS_INTEGRATION=1 CHIPGO_LVS_SRAM_VIEWS=/path/to/coral-views \
  python3 engine/chipgo_engine/tests/test_lvs_connectivity.py -k real_sram_wrapper
```

The fixture connects wrapper-level metal and labels to the macro's existing
pin conductors. The positive case requires all 286 wrapper ports and 415,929
SRAM transistors to match. The modified macro geometry must be rejected before
comparison runs.

## 中文说明

固定库的 `TAPCELL_X1` 有实际有源区、接触孔及电源金属，但没有独立的 N+/P+
图形。提取规则根据该库单元已有的接触孔与金属连接阱接触。输入 GDS 保持原始内容。
行端单元同样可能使用 `TAPCELL_X1`，不能以常规 tap 插入数量为零推断没有阱接触。

阱区使用局部标签并沿真实几何追踪，禁止把断开的阱岛全局短接。测试中的正常连接
必须通过，七类真实故障必须失败。芯片仍须通过全部独立验收；研究规则 LVS
通过不等于晶圆厂制造签核。

真实 SRAM 的复验使用上方的 `real_sram_wrapper` 测试。夹具将顶层金属和标签接到
Coral 512×128 宏的实际引脚导体，要求顶层 286 个端口和宏内 415,929 个晶体管
全部匹配。宏的几何被修改时，应在进入晶体管级比较前拒绝验收。
