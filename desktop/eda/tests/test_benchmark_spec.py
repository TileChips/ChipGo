import json
import sys
import tempfile
import unittest
import hashlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from benchmark_spec import load, observed_checks, status, oracle_identity_errors, contract_hash


class BenchmarkSpecTests(unittest.TestCase):
    def test_common_check_count_format(self):
        self.assertEqual(observed_checks('CHECKS_PASSED=3126 CHECKS_TOTAL=3126\nFUNCTIONAL_PASS'),3126)
        self.assertIsNone(observed_checks('CHECKS_PASSED=2671 CHECKS_TOTAL=3126\nFUNCTIONAL_PASS'))
        self.assertEqual(observed_checks('CHECKS_PASSED=0 CHECKS_TOTAL=0\nFUNCTIONAL_PASS'),0)
    def test_exact_bytes_and_both_data_manifest_forms(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);(root/'tb.v').write_bytes(b'testbench')
            lf=b'00\nff\n';crlf=lf.replace(b'\n',b'\r\n')
            (root/'vectors.hex').write_bytes(crlf)
            contract={'testbench':'tb.v','data_files':{'vectors.hex':'vectors.hex'},'test_vector_hash':hashlib.sha256(lf).hexdigest()}
            self.assertIn('vector_hash',oracle_identity_errors(root,contract))
            (root/'vectors.hex').write_bytes(lf)
            self.assertEqual(oracle_identity_errors(root,contract),[])
            h=contract_hash(root,contract)
            contract['data_files']=[dict(source='vectors.hex',target='vectors.hex',sha256=hashlib.sha256(lf).hexdigest())]
            self.assertEqual(contract_hash(root,contract),h)
            (root/'vectors.hex').write_bytes(b'01\nff\n')
            self.assertIn('data_hash:vectors.hex',oracle_identity_errors(root,contract))
            self.assertIn('vector_hash',oracle_identity_errors(root,contract))

    def test_task_and_frozen_oracle_share_check_count(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            (folder / 'config.json').write_text(json.dumps({'DESIGN_NAME': 'demo', 'CLOCK_PORT': 'clk', 'CLOCK_PERIOD': 20}))
            (folder / 'tb.v').write_text('module tb; endmodule')
            (folder / 'verification-contract.json').write_text(json.dumps({'testbench': 'tb.v', 'expected_checks': 10}))
            (folder / 'task-requirements.json').write_text(json.dumps({'requirements': {'definition': {'functionalSpec': 'FUNCTIONAL_PASS checks=10'}}}))
            spec = load(folder)
            self.assertEqual(spec['expected_checks'], 10)
            self.assertEqual(spec['task_expected_checks'], 10)
            self.assertEqual(observed_checks('FUNCTIONAL_PASS checks=9'), 9)

    def test_result_status_is_fail_closed(self):
        self.assertEqual(status(passed=False, invalid=True), 'INVALID_BENCHMARK')
        self.assertEqual(status(passed=False, incomplete=True), 'INCOMPLETE')
        self.assertEqual(status(passed=True, limitations=True), 'PASS_WITH_LIMITATIONS')


if __name__ == '__main__':
    unittest.main()
