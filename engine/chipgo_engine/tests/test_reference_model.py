import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from reference_model import qualify_model
from common import save


class ReferenceModelTests(unittest.TestCase):
    def test_generator_cannot_mount_dut_or_precomputed_expected_values(self):
        for mode in ('valid', 'changed', 'linked'):
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as td:
                root=Path(td);inp=root/'input';ref=inp/'_acceptance';ref.mkdir(parents=True)
                (inp/'dut.v').write_text('PRIVATE_DUT')
                for name,text in [('model.py','model'),('SPEC.md','spec'),('vectors.hex','00\n'),('tb.v','PRIVATE_DRIVER')]:
                    (ref/name).write_text(text)
                save(inp/'task-requirements.json',{'requirements':{'definition':{'functionalSpec':'spec'}}})
                save(ref/'reference.json',dict(schema=1,basis='specification',expected_values='independent-model',specification={'functionalSpec':'spec'},model='model.py',spec_files=['SPEC.md']))
                save(ref/'acceptance.json',dict(testbench='tb.v',data_files={'data/vectors.hex':'vectors.hex'}))
                def execute(argv,log,timeout):
                    self.assertIn('--network',argv);self.assertIn('none',argv)
                    mounted=[argv[i+1] for i,arg in enumerate(argv) if arg=='-v']
                    self.assertEqual(len(mounted),2)
                    model_dir=Path(mounted[0].rsplit(':',2)[0])
                    self.assertEqual({p.name for p in model_dir.iterdir()},{'model.py','SPEC.md'})
                    generated=Path(mounted[1].rsplit(':',2)[0])
                    vectors=generated/'data/vectors.hex'
                    vectors.parent.mkdir()
                    if mode == 'linked':
                        other=generated/'original.hex'
                        other.write_bytes((ref/'vectors.hex').read_bytes())
                        try:
                            vectors.symlink_to(other)
                        except OSError as error:
                            self.skipTest('Fixture requires symbolic link support: '+str(error))
                    else:
                        vectors.write_bytes(b'ff\n' if mode == 'changed' else (ref/'vectors.hex').read_bytes())
                    return {'returncode':0}
                with patch('reference_model.command',side_effect=execute),patch('reference_model.resource_policy',return_value={}),patch('reference_model.docker_resources',return_value=[]),patch('reference_model.subprocess.run'):
                    if mode != 'valid':
                        with self.assertRaisesRegex(ValueError,'REFERENCE_MODEL_VECTOR_MISMATCH'): qualify_model(inp,root/'out')
                    else:
                        result=qualify_model(inp,root/'out');self.assertTrue(result['passed']);self.assertFalse(result['dut_mounted'])
