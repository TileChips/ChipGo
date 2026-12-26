# GF180MCU-C

| Setting | Value |
| --- | --- |
| Flow profile | `orfs-gf180` |
| Cell library | `gf180mcu_fd_sc_mcu9t5v0` |
| Liberty | `lib/gf180mcu_fd_sc_mcu9t5v0__tt_025C_5v00.lib.gz` |
| Routing | `Metal2-Metal5` |
| DRC | `drc/gf180mcu.drc` |
| LVS | `lvs/gf180mcu.lvs` |

[Platform settings](platform.json) · [Asset checksums](lock.json) · [Shared image](../../orfs-lock.json)

The local signoff archive supplies DRC, LVS and CDL. The three Tcl overrides configure power routing, tap insertion and parasitics.

Run from the repository root in the configured Linux environment.

```sh
CHIPGO_ORFS_PROFILE=orfs-gf180 python3 engine/chipgo_engine/doctor.py --managed-setup
```

## GF180MCU-C physical verification assets

`signoff.tar.gz` contains the GF180MCU-C KLayout main DRC deck, LVS deck, and 9-track standard-cell CDL, with the upstream Apache-2.0 license. The exact bundle and each member are pinned in `lock.json`. The implementation image supplies the 5LM/9K technology, 9-track standard cells, typical 5.0 V / 25 °C Liberty, and typical extraction rules.

The inputs to `build-signoff.py` are checkouts of the following revisions, in rules and cell-library order.

- [GF180MCU device and rule library, 9f992d5](https://github.com/google/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/9f992d5a9186d1f7820c58f039c484ad35b2edea)
- [GF180MCU 9-track cell library, 3781fd2](https://github.com/google/globalfoundries-pdk-libs-gf180mcu_fd_sc_mcu9t5v0/tree/3781fd2951da6e3dc4600e52d997398a9463caeb)

The main DRC deck is distributed verbatim. The LVS deck includes the physical p+ taps in the substrate global connection. The CDL adapter maps device class names and writes named antenna-diode dimensions for the deck's SPICE reader. The sealed-ODB reference keeps transistor bulk terminals and binds the CDL-only VNW and VPW terminals to their named supply terminals. `write_cdl -include_fillers` preserves the MOS decoupling fillers for strict comparison.

`pdn.tcl` uses standard via cuts on the process grid. `tapcell.tcl` sets the tap spacing for the selected 5 V rules. `rc.tcl` uses the technology LEF's nominal cut resistance in PDNSim. The block flow runs the main layout DRC and routed-net antenna checks. The separate chip density runset is outside this block acceptance scope.
