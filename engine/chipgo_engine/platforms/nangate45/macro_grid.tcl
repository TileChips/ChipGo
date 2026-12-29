# Keep the platform grid. A cell-specific macro grid takes precedence over
# its -default templates, without changing the standard-cell straps.
source [file join $::env(PLATFORM_DIR) grid_strategy-M1-M4-M7.tcl]

namespace eval chipgo {}

proc chipgo::has_edge_supplies {master clearance} {
    set left [$master getWidth]
    set right 0
    set rails {}
    foreach term [$master getMTerms] {
        set type [$term getSigType]
        foreach pin [$term getMPins] {
            foreach shape [$pin getGeometry] {
                set layer [$shape getTechLayer]
                if {$layer eq "NULL" || [$layer getRoutingLevel] >= 7} {return 0}
                set level [$layer getRoutingLevel]
                if {$type in {POWER GROUND}} {
                    if {$level > 4} {return 0}
                    if {$level != 4} {continue}
                    set height [expr {[$shape yMax] - [$shape yMin]}]
                    # Cover at least two pitches of the platform's M7 mesh.
                    if {$height < [ord::microns_to_dbu 60] ||
                        $height <= [$shape xMax] - [$shape xMin]} {return 0}
                    lappend rails [list $type [$shape xMin] [$shape xMax]]
                } elseif {$level in {5 6}} {
                    set left [expr {min($left, [$shape xMin])}]
                    set right [expr {max($right, [$shape xMax])}]
                }
            }
        }
    }
    # Require both supplies on each side of the signal pin envelope. Leave
    # internal rails and macros without M5/M6 signal access on the native grid.
    if {$left >= $right || [llength $rails] != 4} {return 0}
    set edges {}
    foreach rail $rails {
        lassign $rail type lo hi
        if {$hi + $clearance <= $left} {
            dict set edges $type-left 1
        } elseif {$lo - $clearance >= $right} {
            dict set edges $type-right 1
        } else {
            return 0
        }
    }
    if {[dict size $edges] != 4} {return 0}
    foreach obstruction [$master getObstructions] {
        set layer [$obstruction getTechLayer]
        if {$layer eq "NULL" || [$layer getRoutingLevel] >= 5} {return 0}
    }
    return 1
}

proc chipgo::select_macro_grids {} {
    set clearance 0
    foreach name {metal5 metal6} {
        set layer [[ord::get_db_tech] findLayer $name]
        set clearance [expr {max($clearance, [$layer getSpacing] + [$layer getWidth])}]
    }
    set patterns {}
    foreach lib [[ord::get_db] getLibs] {
        foreach master [$lib getMasters] {
            if {![$master isBlock] || ![has_edge_supplies $master $clearance]} {continue}
            # -cells expects Tcl regular expressions, not literal master names.
            set name [$master getName]
            lappend patterns [format {^%s$} [regsub -all {[][\\.^$*+?()|{}]} $name {\\&}]]
            puts "ChipGO: Selected metal4 to metal7 edge supply connections for $name."
        }
    }
    if {![llength $patterns]} {return}
    define_pdn_grid -name chipgo_edge_supply -voltage_domains CORE -macro \
        -orient {R0 R180 MX MY} -cells [lsort -unique $patterns] -halo {2 2 2 2}
    add_pdn_connect -grid chipgo_edge_supply -layers {metal4 metal7}
}

chipgo::select_macro_grids
