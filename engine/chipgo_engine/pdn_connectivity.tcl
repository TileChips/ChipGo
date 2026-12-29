# ORFS calls POST_PDN_TCL immediately after pdngen. Standard cells are not
# legalized yet. PSM's floorplanning check includes the grid and fixed macros
# without requiring final cell/IO connections. Keep the full final IR check.
namespace eval chipgo {}

proc chipgo::pdn_failures {block report} {
    # The native message limit may truncate the list of affected terminals.
    # Read PSM's marker sources, preserving hierarchical names and bus bits.
    set macros {}
    set shorts 0
    if {[file isfile $report]} {
        set stream [open $report r]
        try {
            while {[gets $stream line] >= 0} {
                if {[string match "violation type: Shorts*" $line]} {incr shorts}
                if {![regexp {^\s*srcs:} $line]} {continue}
                foreach token [regexp -all -inline {\S+} $line] {
                    if {![regexp {^inst:(.+)$} $token _ name] &&
                        ![regexp {^iterm:(.+)/[^/]+$} $token _ name]} {continue}
                    set inst [$block findInst $name]
                    if {$inst ne "NULL" && [$inst isBlock]} {
                        dict set macros $name 1
                    }
                }
            }
        } finally {
            close $stream
        }
    }
    return "shorts=$shorts macros=[join [lsort [dict keys $macros]] ,]"
}

proc chipgo::check_pdn {} {
    puts "ChipGO: Checking power grid and fixed macro connectivity after PDN generation."
    set block [ord::get_db_block]
    set failures {}
    set checked {}
    set index 0
    foreach net [$block getNets] {
        set type [$net getSigType]
        if {$type ni {POWER GROUND} || ![llength [$net getSWires]]} {continue}
        set name [$net getName]
        dict set checked $type 1
        set report [file join $::env(REPORTS_DIR) 2_4_chipgo_pdn_[incr index].rpt]
        if {[file isfile $report]} {file delete $report}
        set failed [catch {
            check_power_grid -net $name -floorplanning -dont_require_terminals -error_file $report
        } result options]
        if {$failed && ![string match "PSM-*" $result]} {return -options $options $result}
        if {$failed || !$result} {
            lappend failures "net=$name code=$result [pdn_failures $block $report]"
        }
    }
    foreach type {POWER GROUND} {
        if {![dict exists $checked $type]} {lappend failures "missing $type grid"}
    }
    if {[llength $failures]} {error "CHIPGO_PDN_CHECK_FAILED [join $failures { | }]"}
    puts "ChipGO: PDN connectivity passed for $index supply nets."
}

chipgo::check_pdn
