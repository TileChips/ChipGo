import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from functional_clocks import clock_view

class FunctionalClockTests(unittest.TestCase):
    def design(self,extra='',clock='c2'):
        return 'module core(input clk, input a, output q);\n'+extra+"\nCLKBUF_X2 b1(.A(clk),.Z(c1));\nBUF_X2 b2(.A(c1),.Z(c2));\nDFFR_X1 ff(.CK("+clock+"),.D(a),.RN(rst),.Q(q));\nendmodule\n"
    def test_clock_only_identity_view(self):
        text=self.design();new,e=clock_view(text,'core','clk')
        self.assertEqual(new,text.replace('.CK(c2)','.CK(clk)'))
        self.assertEqual(e['changed_clock_pins'][0]['buffers'],['b2','b1'])
        self.assertIn('.D(a)',new)
    def test_gates_inverters_other_domains_and_multidrivers_are_not_bypassed(self):
        for extra,clock in [('AND2_X1 g(.A(clk),.B(en),.Z(gated));','gated'),('INV_X1 i(.A(clk),.ZN(inverted));','inverted'),('', 'other_clock'),('AND2_X1 g(.A(a),.B(en),.Z(c2));','c2'),('assign c2 = a;','c2')]:
            text=self.design(extra,clock)
            self.assertEqual(clock_view(text,'core','clk')[0],text)
    def test_other_modules_and_comment_decoys_unchanged(self):
        other=self.design().replace('module core','module other')
        text=other+'\n'+self.design('// BUF_X2 fake(.A(a),.Z(c2));')
        new,e=clock_view(text,'core','clk')
        self.assertTrue(new.startswith(other));self.assertEqual(len(e['changed_clock_pins']),1)
        self.assertIn('// BUF_X2 fake(.A(a),.Z(c2));',new)

if __name__=='__main__':unittest.main()
