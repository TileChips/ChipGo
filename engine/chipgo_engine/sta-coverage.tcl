read_liberty $::env(CHIPGO_STA_LIBERTY)
if {[info exists ::env(CHIPGO_STA_MACRO_LIBS)]} {
    foreach liberty $::env(CHIPGO_STA_MACRO_LIBS) {
        read_liberty $liberty
    }
}
read_db $::env(CHIPGO_STA_ODB)
read_sdc $::env(CHIPGO_STA_SDC)
puts "check_setup -verbose -unconstrained_endpoints"
check_setup -verbose -unconstrained_endpoints
puts "ChipGO endpoint coverage completed"
if {[info exists ::env(CHIPGO_STA_SPEF)]} {
    if {[catch {
        read_spef $::env(CHIPGO_STA_SPEF)
        puts "ChipGO endpoint slack samples"
        foreach mode {max min} {
            report_checks -path_delay $mode -group_path_count 500 -endpoint_path_count 1 -format end -digits 4
        }
        puts "ChipGO endpoint slack samples completed"
    } message]} {
        puts "Slack samples unavailable: $message"
    }
}
