# ORFS PRE_CTS_TCL. Optionally defer hold optimization to routed parasitics.
set ::chipgo_cts_buffer_percent $::env(CHIPGO_CTS_MAX_BUFFER_PERCENT)
set ::chipgo_cts_defer_hold [expr {[info exists ::env(CHIPGO_CTS_DEFER_HOLD)] &&
                                    $::env(CHIPGO_CTS_DEFER_HOLD) == 1}]
rename repair_timing chipgo_original_repair_timing
proc repair_timing {args} {
  if {$::chipgo_cts_defer_hold} {
    puts "ChipGO: CTS setup repair only; hold repair deferred to global routing"
    tailcall chipgo_original_repair_timing -setup {*}$args
  }
  tailcall chipgo_original_repair_timing {*}$args -max_buffer_percent $::chipgo_cts_buffer_percent
}
