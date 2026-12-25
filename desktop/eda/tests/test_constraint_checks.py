'''Positive and negative regressions for fail-closed constant-endpoint proofs.'''
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from constraint_checks import (constraint_admission,proven_constant_endpoints,
                                proven_constant_outputs,proven_constant_register_inputs,
                                unconstrained_are_proven)


class ConstantEndpointProofTests(unittest.TestCase):
    def test_sky130_tie_proof_rejects_a_second_possible_driver(self):
        netlist='''module top (clk, d, q);
 input clk;
 input d;
 output q;
 wire tied;
 sky130_fd_sc_hd__conb_1 tie_cell (.LO(tied));
 assign q = tied;
 sky130_fd_sc_hd__dfxtp_1 reg0 (.CLK(clk), .D(tied), .Q(unused));
endmodule
'''
        self.assertEqual(proven_constant_endpoints(netlist,'top'),['q','reg0/D'])
        conflict=netlist.replace('endmodule','sky130_fd_sc_hd__buf_1 other (.A(d), .X(tied));\nendmodule')
        self.assertEqual(proven_constant_endpoints(conflict,'top'),[])

    def test_output_and_register_ties_are_proven_together(self):
        nl='''module top (clk, q);
 input clk;
 output q;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 assign q = tied;
 DFFR_X2 u_reg (.CK(clk), .D(tied), .Q(unused));
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),['q'])
        self.assertEqual(proven_constant_register_inputs(nl,'top'),['u_reg/D'])
        self.assertEqual(proven_constant_endpoints(nl,'top'),['q','u_reg/D'])

    def test_literal_aliases_and_d_pin_spacing_are_proven(self):
        nl='''module top;
 output q;
 wire data;
 assign data = 1'b1;
 assign q = data;
 DFF_X1 u_lit (.D(1'b0));
 DFF_X2 u_alias (.D ( data ));
endmodule
'''
        self.assertEqual(proven_constant_endpoints(nl),['q','u_lit/D','u_alias/D'])

    def test_dynamic_unknown_and_mixed_literals_are_not_waived(self):
        nl='''module top (clk, d);
 input clk;
 input d;
 DFFR_X2 u_dyn (.CK(clk), .D(d));
 DFFR_X2 u_x (.CK(clk), .D(1'bx));
 DFFR_X2 u_z (.CK(clk), .D(1'bz));
 DFFR_X2 u_mixed (.CK(clk), .D(2'b01));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])

    def test_expression_driver_is_never_treated_as_an_alias(self):
        nl='''module top (clk, dyn, q);
 input clk;
 input dyn;
 output q;
 wire tied;
 wire data;
 LOGIC0_X1 tie (.Z(tied));
 assign q = tied & dyn;
 assign data = tied | dyn;
 DFFR_X2 u_reg (.CK(clk), .D(data));
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),[])
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])

    def test_multiple_drivers_and_tie_plus_assign_are_not_waived(self):
        nl='''module top (clk, dyn, q);
 input clk;
 input dyn;
 output q;
 wire tied;
 wire data;
 LOGIC0_X1 tie (.Z(tied));
 assign q = tied;
 assign q = dyn;
 assign data = tied;
 assign data = dyn;
 assign tied = 1'b0;
 DFFR_X2 u_reg (.CK(clk), .D(data));
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),[])
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])

    def test_two_tie_cells_on_one_net_are_not_waived(self):
        nl='''module top;
 LOGIC0_X1 tie0 (.Z(tied));
 LOGIC0_X1 tie1 (.Z(tied));
 DFF_X1 u_reg (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])
        self.assertEqual(proven_constant_outputs(nl),[])

    def test_alias_cycle_is_not_waived(self):
        nl='''module top (clk);
 input clk;
 wire a;
 wire b;
 assign a = b;
 assign b = a;
 DFFR_X2 u_reg (.CK(clk), .D(a));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])

    def test_whole_bus_assignment_blocks_bit_level_tie_proof(self):
        nl='''module top;
 output [1:0] q;
 LOGIC0_X1 tie (.Z(q[0]));
 assign q = dynamic;
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),[])

    def test_slice_expression_blocks_bit_level_tie_proof(self):
        nl='''module top;
 output [1:0] q;
 LOGIC0_X1 tie (.Z(q[0]));
 assign q[1:0] = dynamic;
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),[])

    def test_bus_bits_without_a_whole_net_driver_are_proven(self):
        nl='''module top;
 output [1:0] q;
 LOGIC0_X1 tie0 (.Z(q[0]));
 assign q[1] = 1'b0;
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl,'top'),['q[0]','q[1]'])

    def test_only_storage_cells_and_their_d_pins_are_considered(self):
        nl='''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 MUX2_X1 u_mux (.A(tied), .B(tied), .S(tied), .Z(unused));
 UNKNOWN_X1 u_fake (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_register_proof_is_scoped_to_the_top_module(self):
        nl='''module top (clk,dynamic);
 input clk;
 input dynamic;
 DFFR_X2 u_reg (.CK(clk), .D(dynamic));
endmodule
module helper (clk);
 input clk;
 LOGIC0_X1 tie (.Z(tied));
 DFFR_X2 u_reg (.CK(clk), .D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])
        self.assertEqual(proven_constant_register_inputs(nl),[])
        self.assertEqual(proven_constant_register_inputs(nl,'other'),[])

    def test_duplicate_top_module_fails_closed(self):
        nl='''module top;
 DFF_X1 u_reg (.D(1'b0));
endmodule
module top;
 DFF_X1 u_reg (.D(1'b0));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl,'top'),[])

    def test_commented_out_logic_cannot_prove_an_endpoint(self):
        nl='''module top;
 output q;
 wire tied;
 /*
 LOGIC0_X1 tie (.Z(tied));
 */
 assign q = tied;
 /* DFFR_X2 u_reg (.D(1'b0)); */
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl),[])
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_literal_forms_are_conservative(self):
        cases=(
            ('''1'b0''',['u/D']),
            ('''1'b1''',['u/D']),
            ('''4'h0''',['u/D']),
            ('''4'hf''',['u/D']),
            ('''8'd0''',['u/D']),
            ('''8'd255''',['u/D']),
            ('''8'b1111_1111''',['u/D']),
            ('''2'b01''',[]),
            ('''1'bx''',[]),
            ('''1'bz''',[]),
            ('''4'd3''',[]),
        )
        for literal,expected in cases:
            with self.subTest(literal=literal):
                nl=f'''module top;
 DFF_X1 u (.D({literal}));
endmodule
'''
                self.assertEqual(proven_constant_register_inputs(nl),expected)

    def test_module_structure_must_be_fully_recognized(self):
        single_line='module top; output q; LOGIC0_X1 tie (.Z(q)); endmodule module helper; output q; LOGIC0_X1 tie2 (.Z(q)); endmodule'
        self.assertEqual(proven_constant_outputs(single_line,'top'),[])
        one_line='module top; output q; LOGIC0_X1 tie (.Z(q)); endmodule'
        self.assertEqual(proven_constant_outputs(one_line,'top'),[])
        nested='''module top;
 output q;
 module helper;
 output q;
endmodule
endmodule
'''
        self.assertEqual(proven_constant_outputs(nested,'top'),[])

    def test_pure_fragment_without_module_keyword_still_proves(self):
        nl='output q; LOGIC0_X1 tie (.Z(q));'
        self.assertEqual(proven_constant_outputs(nl),['q'])

    def test_non_library_type_substrings_are_not_cells(self):
        fake_conb='''module top;
 wire fake_tied;
 wire spacer; unknown_LOGIC0_X1 tie (.Z(fake_tied));
 DFF_X1 u (.D(fake_tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(fake_conb),[])
        fake_flop='''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 wire spacer; unknown_DFF_X1 u_fake (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(fake_flop),[])

    def test_storage_type_must_be_an_exact_library_family(self):
        nl='''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 DFF_X1_foo u_fake (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])
        nl='''module top;
 wire tied;
 LOGIC0_X1_foo tie (.Z(tied));
 DFF_X1 u (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_foreign_instance_disables_constant_waivers(self):
        nl='''module top;
 output q;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 assign q = tied;
 my_macro u_macro (.A(tied));
 DFF_X1 u (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl),[])
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_tie_net_driven_by_a_cell_output_is_rejected(self):
        nl='''module top;
 output q;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 BUF_X1 drive (.A(dynamic), .Z(tied));
 assign q = tied;
 DFF_X1 u (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_outputs(nl),[])
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_sequential_output_pin_driving_a_tie_net_is_rejected(self):
        for pin in ('Q','QN'):
            with self.subTest(pin=pin):
                nl=f'''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 DFF_X1 drive (.D(dynamic), .{pin}(tied));
 DFF_X1 u (.D(tied));
endmodule
'''
                self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_clock_gate_and_adder_outputs_are_rejected(self):
        cases=(('CLKGATE_X1','.E(dynamic), .CK(clk), .GCK(tied)'),
               ('FA_X1','.A(dynamic), .B(dynamic), .CI(dynamic), .CO(tied)'),
               ('FA_X1','.A(dynamic), .B(dynamic), .CI(dynamic), .S(tied)'))
        for cell,pins in cases:
            with self.subTest(cell=cell):
                nl=f'''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 {cell} drive ({pins});
 DFF_X1 u (.D(tied));
endmodule
'''
                self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_assign_target_also_driven_by_a_cell_output_is_rejected(self):
        nl='''module top;
 wire tied;
 wire data;
 LOGIC0_X1 tie (.Z(tied));
 assign data = tied;
 BUF_X1 drive (.A(dynamic), .Z(data));
 DFF_X1 u (.D(data));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])

    def test_unrecognized_cell_pin_is_treated_as_a_possible_driver(self):
        nl='''module top;
 wire tied;
 LOGIC0_X1 tie (.Z(tied));
 DFF_X1 u0 (.D(dynamic), .MYSTERY(tied));
 DFF_X1 u1 (.D(tied));
endmodule
'''
        self.assertEqual(proven_constant_register_inputs(nl),[])


class ReportWaiverTests(unittest.TestCase):
    def test_register_endpoint_requires_matching_proof(self):
        section='''Warning: There are 2 unconstrained endpoints.
  q
  u_reg/D
'''
        self.assertTrue(unconstrained_are_proven(section,['q','u_reg/D']))
        self.assertFalse(unconstrained_are_proven(section,['q']))
        self.assertTrue(unconstrained_are_proven(section,['q','u_reg/D','other']))

    def test_duplicate_or_miscounted_endpoints_are_rejected(self):
        duplicate='''Warning: There are 2 unconstrained endpoints.
  q
  q
'''
        self.assertFalse(unconstrained_are_proven(duplicate,['q']))
        extra='''Warning: There are 1 unconstrained endpoint.
  q
  u_reg/D
'''
        self.assertFalse(unconstrained_are_proven(extra,['q','u_reg/D']))
        other='''Warning: There are 1 unconstrained endpoint.
Warning: clock missing
  q
'''
        self.assertFalse(unconstrained_are_proven(other,['q']))


class ConstraintAdmissionTests(unittest.TestCase):
    NETLIST='''module top (clk, q);
 input clk;
 output [1:0] q;
 wire lo;
 LOGIC0_X1 tie_lo (.Z(lo));
 assign q[0] = lo;
 LOGIC1_X1 tie_hi (.Z(q[1]));
 DFFR_X2 u0 (.CK(clk), .D(lo), .Q(unused0));
 DFF_X1 u1 (.CK(clk), .D(q[1]), .Q(unused1));
endmodule
'''
    REPORT='''check_setup -verbose -unconstrained_endpoints
===========================================================================
Warning: There are 4 unconstrained endpoints.
  q[0]
  q[1]
  u0/D
  u1/D
'''

    def check(self,report=None,netlist=None,corners=('nom_tt',)):
        if report is None:report=self.REPORT
        if netlist is None:netlist=self.NETLIST
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'nom_tt'/'checks.rpt'
            path.parent.mkdir()
            path.write_text(report)
            return constraint_admission(folder,list(corners),netlist,'top','frozen.sdc')

    def test_all_proven_endpoints_are_admitted(self):
        result=self.check()
        self.assertTrue(result['passed'])
        self.assertEqual(result['failures'],[])
        self.assertEqual(result['constant_endpoints'],['q[0]','q[1]','u0/D','u1/D'])
        self.assertEqual(result['constant_output_endpoints'],['q[0]','q[1]'])
        self.assertEqual(result['constant_register_endpoints'],['u0/D','u1/D'])

    def test_dynamic_register_endpoint_is_rejected(self):
        result=self.check(netlist=self.NETLIST.replace('.D(lo)','.D(dynamic)'))
        self.assertFalse(result['passed'])
        self.assertEqual(result['failures'][0]['reason'],'incomplete_constraints')
        self.assertIn('u0/D',result['failures'][0]['detail'])

    def test_unproven_extra_endpoint_is_rejected(self):
        report=self.REPORT.replace('''  u1/D
''','''  u1/D
  u2/D
''').replace('There are 4','There are 5')
        result=self.check(report=report)
        self.assertFalse(result['passed'])
        self.assertIn('u2/D',result['failures'][0]['detail'])

    def test_missing_report_and_empty_corner_list_fail_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            result=constraint_admission(folder,['nom_tt'],self.NETLIST,'top','frozen.sdc')
            self.assertFalse(result['passed'])
        with tempfile.TemporaryDirectory() as folder:
            result=constraint_admission(folder,[],self.NETLIST,'top','frozen.sdc')
            self.assertFalse(result['passed'])
            self.assertEqual(result['failures'][0]['reason'],'missing_sta_corners')
