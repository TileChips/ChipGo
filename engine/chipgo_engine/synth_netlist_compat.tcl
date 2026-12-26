# Use the pinned ORFS synthesis and mapped-netlist checks. OpenSTA's structural
# Verilog reader rejects signed declarations. Signed arithmetic is already
# implemented by the mapped cells, so the handoff needs only the packed bits.
source $::env(CHIPGO_SYNTH_SCRIPT)

set netlist [file join $::env(RESULTS_DIR) $::env(CHIPGO_MAPPED_NETLIST)]
set channel [open $netlist rb]
set mapped [read $channel]
close $channel

# Match declaration prefixes emitted by the pinned Yosys writer. Preserve
# ranges, names, attributes, instances and expressions byte for byte.
set declarations {^([ \t]*(?:input|output|inout|wire)[ \t]+)signed[ \t]+(?=[^ \t;\r\n])}
set count [regsub -all -line $declarations $mapped {\1} normalized]
if {$count > 0} {
    file copy -force $netlist ${netlist}.raw
    set channel [open ${netlist}.tmp wb]
    puts -nonewline $channel $normalized
    close $channel
    file rename -force ${netlist}.tmp $netlist
    puts "ChipGO OpenSTA netlist compatibility: normalized $count signed declarations; original: ${netlist}.raw"
}
