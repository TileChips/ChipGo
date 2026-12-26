namespace eval chipgo {}

proc chipgo::fail {message} {
    error "CHIPGO_PHYSICAL_CONSTRAINT: $message"
}

proc chipgo::box_values {box} {
    return [list [$box xMin] [$box yMin] [$box xMax] [$box yMax]]
}

proc chipgo::overlaps {a b} {
    lassign $a ax ay ar at
    lassign $b bx by br bt
    return [expr {$ax < $br && $ar > $bx && $ay < $bt && $at > $by}]
}

proc chipgo::report {name header records} {
    set path [file join $::env(REPORTS_DIR) $name]
    set stream [open $path.tmp w]
    puts $stream [join $header \t]
    foreach record $records {puts $stream [join $record \t]}
    close $stream
    file rename -force $path.tmp $path
}

proc chipgo::macro_placements {mode rows} {
    set block [ord::get_db_block]
    set units [$block getDbUnitsPerMicron]
    set grid [[ord::get_db_tech] getManufacturingGrid]
    lassign [box_values [$block getCoreArea]] cx cy cr ct
    set placed {}
    foreach inst [$block getInsts] {
        if {[$inst isBlock] && ($mode eq "verify" || [$inst isFixed])} {
            dict set placed [$inst getName] [box_values [$inst getBBox]]
        }
    }
    set boxes {}
    set evidence {}
    foreach row $rows {
        lassign $row name x_um y_um orientation
        set inst [$block findInst $name]
        if {$inst eq "NULL" || ![$inst isBlock]} {fail "Hard macro not found: $name"}
        set x [expr {round($x_um * $units)}]
        set y [expr {round($y_um * $units)}]
        if {abs($x_um * $units - $x) > 1e-6 || abs($y_um * $units - $y) > 1e-6 ||
            ($grid > 0 && ($x % $grid != 0 || $y % $grid != 0))} {
            fail "Macro location is off the manufacturing grid: $name"
        }
        set master [$inst getMaster]
        set right [expr {$x + [$master getWidth]}]
        set top [expr {$y + [$master getHeight]}]
        if {$x < $cx || $y < $cy || $right > $cr || $top > $ct} {
            fail "Macro would extend outside the core: $name"
        }
        set box [list $x $y $right $top]
        dict set boxes $name $box
        if {$mode eq "verify"} {
            if {![dict exists $placed $name] || [dict get $placed $name] ne $box ||
                ![$inst isFixed] || [$inst getOrient] ne $orientation} {
                fail "Macro placement or orientation differs from the request: $name"
            }
            lappend evidence [list $name [$master getName] $orientation {*}$box $units]
        }
    }
    set all_boxes [dict merge $placed $boxes]
    dict for {name box} $boxes {
        dict for {other other_box} $all_boxes {
            if {$name ne $other && [overlaps $box $other_box]} {fail "Macros overlap: $name and $other"}
        }
    }
    if {$mode eq "apply"} {
        foreach row $rows {
            lassign $row name x_um y_um orientation
            place_macro -macro_name $name -location [list $x_um $y_um] -orientation $orientation -exact
        }
    } else {
        report 2_chipgo_macro_placements.rpt {instance master orientation x_min_dbu y_min_dbu x_max_dbu y_max_dbu dbu_per_um} $evidence
    }
}

proc chipgo::track_capacity {block horizontal start end min_tracks} {
    # Count a conservative upper bound before invoking the native slot allocator.
    # OpenROAD also checks corner clearance, blockages and contiguous free slots.
    set layers [expr {$horizontal ? $::env(IO_PLACER_V) : $::env(IO_PLACER_H)}]
    set tech [ord::get_db_tech]
    set capacity 0
    foreach layer_name $layers {
        set layer [$tech findLayer $layer_name]
        if {$layer eq "NULL"} {continue}
        set grid [$block findTrackGrid $layer]
        if {$grid eq "NULL"} {continue}
        set tracks [expr {$horizontal ? [$grid getGridX] : [$grid getGridY]}]
        set count 0
        foreach track $tracks {
            if {$track >= $start && $track <= $end} {incr count}
        }
        incr capacity [expr {($count + $min_tracks - 1) / $min_tracks}]
    }
    return $capacity
}

proc chipgo::io_pin_groups {mode rows min_tracks} {
    set block [ord::get_db_block]
    set units [$block getDbUnitsPerMicron]
    lassign [box_values [$block getDieArea]] dx dy dr dt
    set evidence {}
    set group 0
    foreach row $rows {
        incr group
        lassign $row edge start_um end_um pins
        set start [expr {ceil($start_um * $units - 1e-6)}]
        set end [expr {floor($end_um * $units + 1e-6)}]
        set horizontal [expr {$edge in {bottom top}}]
        lassign [expr {$horizontal ? [list $dx $dr] : [list $dy $dt]}] low high
        if {$start_um * $units < $low - 1e-6 || $end_um * $units > $high + 1e-6 || $start > $end} {
            fail "I/O group $group interval is outside the $edge die edge"
        }
        set terms {}
        foreach pin $pins {
            set term [$block findBTerm $pin]
            if {$term eq "NULL" || [$term getSigType] in {POWER GROUND}} {
                fail "Top-level signal pin not found: $pin (group $group)"
            }
            lappend terms $term
            if {$mode ne "verify"} {continue}
            set shapes 0
            foreach bpin [$term getBPins] {
                foreach box [$bpin getBoxes] {
                    incr shapes
                    lassign [box_values $box] x y right top
                    set on_edge [dict get [dict create bottom [expr {$y == $dy}] top [expr {$top == $dt}] \
                        left [expr {$x == $dx}] right [expr {$right == $dr}]] $edge]
                    set center2 [expr {$horizontal ? $x + $right : $y + $top}]
                    if {!$on_edge || $center2 < 2 * $start || $center2 > 2 * $end} {
                        fail "Pin $pin was placed outside group $group ($edge $start_um-$end_um um)"
                    }
                    lappend evidence [list $group $pin $edge [[$box getTechLayer] getName] $x $y $right $top $units]
                }
            }
            if {$shapes == 0} {fail "No placed shape for pin $pin (group $group)"}
        }
        if {$mode eq "check"} {
            set capacity [track_capacity $block $horizontal $start $end $min_tracks]
            if {$capacity < [llength $pins]} {
                fail "I/O group $group needs [llength $pins] pins on $edge, but the interval has at most $capacity slots"
            }
        } elseif {$mode eq "apply"} {
            # Use the OpenDB commands behind set_io_pin_constraint so exact
            # bus names and signed DBU coordinates survive Tcl parsing.
            odb::add_names_constraint $pins $edge [expr {int($start)}] [expr {int($end)}]
            if {[llength $terms] > 1} {odb::add_pin_group $terms 0}
        }
    }
    if {$mode eq "verify"} {
        report 3_chipgo_io_pin_groups.rpt {group pin edge layer x_min_dbu y_min_dbu x_max_dbu y_max_dbu dbu_per_um} $evidence
    }
}
