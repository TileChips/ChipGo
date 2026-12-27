# Third-party notices

The root MIT License covers original ChipGO code. It does not relicense third-party components, PDK data, external RTL or external model services.

| Component | Pinned source/version | License / retained notice |
| --- | --- | --- |
| DeepSeek Harness and matching UI packages | https://github.com/deepseek-ai/deepseek-harness / `0.4.0-alpha.1` | MIT; `desktop/licenses/DeepSeek-Harness-MIT.txt` |
| React / React DOM | `18.3.1` | MIT; dependency notices and `desktop/licenses/browser-dependencies.txt` |
| Electron | `44.10.0` | MIT and bundled Chromium/dependency notices; retained by the packager |
| CPython | [python-build-standalone](https://github.com/astral-sh/python-build-standalone) / [per-platform pins](../desktop/src/runtime/python-lock.json) | PSF License and included notices in the packaged `python-runtime` directory |
| pypdf | `6.21.4` | BSD-3-Clause; `desktop/licenses/pypdf.txt` |
| unpdf | `2.2.3` | MIT, with PDF.js and decoder notices in the package's `dist/licenses/` directory |
| ORFS flow variable reference | `flow/scripts/variables.yaml` in the locked ORFS image | BSD-3-Clause. The distributed manual includes the upstream copyright and license in the ORFS attribution chapter. |
| PicoRV32 example RTL | https://github.com/YosysHQ/picorv32 / `ef203c2b0a3fb793280f5114941416c425c5b461` | ISC; [upstream notice](../desktop/examples/projects/PicoRV32/support/licenses/COPYING) |
| Playwright | `1.64.0` | Apache-2.0; development dependency |
| electron-builder | `26.18.0` | MIT; development dependency |
| 7-Zip (Windows installer) | [24.09 source](https://github.com/ip7z/7zip/releases/download/24.09/7z2409-src.tar.xz) | See `resources/host-runtime/7zip/LICENSE.txt` and `COPYING` in the Windows installation. |

The generated browser-license inventory is retained in `desktop/licenses/browser-dependencies.txt`. The authoritative installed package versions and integrity values are locked in `package-lock.json` and `desktop/runtime/dsh/package-lock.json`. Dependency license files remain in their packages. The build uses official DSH UI components with a loader adapter and local streaming fixes. Those upstream portions retain DeepSeek's MIT copyright and notice.

System fonts (including Consolas/Cascadia Code when present) are referenced rather than redistributed. Electron packaging retains `LICENSE.electron.txt` and `LICENSES.chromium.html`.

Yosys, OpenROAD Flow Scripts, OpenROAD, KLayout, Verilator, Icarus, Docker, WSL and PDK libraries are external dependencies under their own licenses. The GF180MCU-C profile ships a small Apache-2.0 archive containing its DRC deck, LVS deck and standard-cell CDL. The archive includes the upstream license. Source revisions and local changes are documented in the [GF180MCU-C asset inventory](../engine/chipgo_engine/platforms/gf180/README.md).

The FreePDK45 LVS deck in `engine/chipgo_engine/platforms/nangate45` is adapted from `laurentc2/FreePDK45_for_KLayout`. The upstream revision and license are recorded in that directory.

The [EDA image](../toolchain/Dockerfile) runs the unmodified KLayout supplied by ORFS for layout, DRC and LVS. Its simulator build stage installs upstream Verilator and Icarus Verilog along with their license files under `/usr/local/share/doc`.

The Workbench includes [Liquid Glass algorithm references and notices](../plugins/dsh/workbench/THIRD_PARTY_LIQUID_GLASS.md).
