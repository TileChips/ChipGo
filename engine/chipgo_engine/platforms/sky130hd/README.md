# SKY130HD

| Setting | Value |
| --- | --- |
| Flow profile | `orfs-sky130hd` |
| Cell library | `sky130_fd_sc_hd` |
| Liberty | `lib/sky130_fd_sc_hd__tt_025C_1v80.lib` |
| Routing | `met1-met5` |
| DRC | `drc/sky130hd.lydrc` |
| LVS | `lvs/sky130hd.lylvs` |

[Platform settings](platform.json) · [Asset checksums](lock.json) · [Shared image](../../orfs-lock.json)

The pinned ORFS image supplies DRC, LVS and CDL. The engine resolves the image’s platform links and checks each file against its digest. No additional local rule deck is required.

From the repository root, run `npm run runtime -- check` to verify all three built-in profiles against the [selected image](../../../../toolchain/README.md).
