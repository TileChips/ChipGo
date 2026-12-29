"""Admission, grid diagnostics and native marker handling."""

import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from pdn_connectivity import power_diagnostic
from tcl_preflight import validate_tcl


class PdnChecks(unittest.TestCase):
    @unittest.skipUnless(shutil.which('tclsh'), 'requires tclsh')
    def test_only_clear_m4_edge_supplies_override_the_native_macro_grid(self):
        hook = Path(__file__).resolve().parents[1]/'platforms/nangate45/macro_grid.tcl'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'grid_strategy-M1-M4-M7.tcl').write_text('set ::native 1\n')
            script = root/'power.tcl'
            # Supply the OpenDB methods the platform script queries, without
            # any real design or dependence on a particular master name.
            script.write_text(r'''
set ::env(PLATFORM_DIR) [pwd]
namespace eval ord {
    proc get_db {} {return db}
    proc get_db_tech {} {return tech}
    proc microns_to_dbu {um} {return $um}
}
proc tech {op name} {return layer}
proc object {id op} {return [dict get $::objects $id $op]}
set objects {
    db {getLibs lib} lib {getMasters master} layer {getWidth 1 getSpacing 1}
    master {getWidth 100 getName {u.a[0]} isBlock 1 getMTerms {v g sig} getObstructions {}}
    v {getSigType POWER getMPins v getGeometry {v0 v1}}
    g {getSigType GROUND getMPins g getGeometry {g0 g1}}
    sig {getSigType SIGNAL getMPins sig getGeometry pin}
    v0 {getTechLayer m4 xMin 0 xMax 1 yMin 0 yMax 90}
    v1 {getTechLayer m4 xMin 99 xMax 100 yMin 0 yMax 90}
    g0 {getTechLayer m4 xMin 2 xMax 3 yMin 2 yMax 88}
    g1 {getTechLayer m4 xMin 97 xMax 98 yMin 2 yMax 88}
    pin {getTechLayer metal xMin 8 xMax 85}
    m4 {getRoutingLevel 4} metal {getRoutingLevel 5}
}
foreach id [dict keys $objects] {interp alias {} $id {} object $id}
proc define_pdn_grid {args} {
    if {!$::native || [lsearch -exact $args -default] >= 0} {error "replaced native grid"}
    set at [lsearch -exact $args -cells]
    set ::pattern [lindex $args [expr {$at+1}] 0]
}
proc add_pdn_connect {args} {set ::layers [dict get $args -layers]}
source [lindex $argv 0]
if {![regexp $pattern {u.a[0]}] || [regexp $pattern {uxax0}] || [regexp $pattern {u.a[0]_next}] ||
    $layers ne "metal4 metal7"} {error "wrong master or layer selection"}
set base $objects
foreach change {{metal getRoutingLevel 3} {metal getRoutingLevel 7} {pin xMin 4}
                {g getGeometry g0} {v0 yMax 20} {master getObstructions pin}} {
    set objects [dict replace $base]
    dict set objects {*}$change
    if {[chipgo::has_edge_supplies master 2]} {error "unsafe override: $change"}
}
''')
            subprocess.run(['tclsh', script, hook], cwd=root, check=True, timeout=10)

    def test_tcl_admission_matches_the_host(self):
        cases = json.loads((Path(__file__).parent/'fixtures/tcl-preflight.json').read_text())
        for text, error, *platform in cases:
            with self.subTest(text=text):
                pdk = platform[0] if platform else 'nangate45'
                if error:
                    with self.assertRaisesRegex(ValueError, 'TCL_PREFLIGHT: POST_PDN_TCL.*'+error):
                        validate_tcl(text, pdk, 'POST_PDN_TCL')
                else:
                    validate_tcl(text, pdk, 'POST_PDN_TCL')

    def test_legacy_macro_pin_short_and_floating_rail(self):
        log = """
[INFO PDN-0001] Inserting grid: grid - core/a[0]
[INFO PDN-0001] Inserting grid: grid - core/b
[WARNING PSM-0043] Shorted shape on net PWR to terminal core/a[0]/data[1] (net x) at (1um, 2um)
[WARNING PSM-0043] Shorted shape on net PWR to instance _5_ at (3um, 4um)
[WARNING PSM-0039] Unconnected instance core/b/PWR at location (5um, 6um).
[ERROR PSM-0069] Check connectivity failed on PWR.
"""
        result = power_diagnostic(log)
        self.assertEqual(result['code'], 'PSM-0069')
        self.assertEqual(result['codes'], ['PSM-0043', 'PSM-0069'])
        self.assertEqual(result['nets'], ['PWR'])
        self.assertEqual(result['macros'], ['core/a[0]', 'core/b'])
        self.assertEqual(result['instances'], ['_5_', 'core/a[0]', 'core/b'])
        self.assertTrue(result['shorted'])

    def test_tail_after_native_message_limit_preserves_grid_evidence(self):
        line = ('Error: pdn.tcl, 9 CHIPGO_PDN_CHECK_FAILED net=VDD code=PSM-0069 shorts=2 '
                'macros=bank0,block/bank1 | net=VSS code=PSM-0069 shorts=0 macros=bank0')
        result = power_diagnostic(line)
        self.assertEqual(result['macros'], ['bank0', 'block/bank1'])
        self.assertEqual(result['nets'], ['VDD', 'VSS'])
        self.assertTrue(result['shorted'])
        self.assertIsNone(power_diagnostic('[INFO PSM-0040] All shapes on net VDD are connected.'))
        self.assertIsNone(power_diagnostic('[ERROR PDN-1027] Options are mutually exclusive.'))
