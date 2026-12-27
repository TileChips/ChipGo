import concurrent.futures
import io
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import layout_preview
import layout_view
import render_preview_one


class LayoutPreviewTests(unittest.TestCase):
    def test_preview_leaves_opendb_export_for_interactive_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory).resolve()
            work = run / 'attempt-01'
            work.mkdir()
            (work / 'verdict.json').write_text(json.dumps({'artifacts': {'gds': {'path': 'chip.gds'}}}))
            (work / 'physical-evidence.json').write_text(json.dumps({'artifacts': {'odb': {'path': 'chip.odb'}}}))
            (work / 'chip.odb').write_bytes(b'fixture-odb')

            def export(argv, *args, **kwargs):
                output = next(arg for arg in argv if arg.startswith('LAYOUT_OUTPUT='))
                (work / Path(output).name / 'summary.json').write_text('{}')
                return {'returncode': 0}

            with patch.object(sys, 'argv', ['render_preview_one.py', str(run), work.name]), \
                    patch.object(sys, 'stdout', io.StringIO()), \
                    patch.object(render_preview_one, 'render_preview', return_value={'ok': True, 'reused': True}) as preview, \
                    patch.object(layout_view, 'docker', return_value=['docker', 'run', '--entrypoint']), \
                    patch.object(layout_view, 'command', side_effect=export) as command:
                self.assertEqual(render_preview_one.main(), 0)
                preview.assert_called_once_with(work, run.name, 'chip.gds', progress=render_preview_one.progress)
                command.assert_not_called()
                geometry = layout_view.prepare(work)
                self.assertTrue(geometry['ok'])
                self.assertEqual(geometry['geometry'], 'chip.odb')
                self.assertEqual(layout_view.prepare(work), geometry)
                command.assert_called_once()

    def test_concurrent_requests_render_once_and_reuse_hash_bound_png(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'chip.gds').write_bytes(b'fixture-gds')
            def render(argv, log, timeout):
                time.sleep(0.15)
                target=next(value.split('=',1)[1] for value in argv if value.startswith('DEMO_PNG='))
                (root / Path(target).name).write_bytes(b'\x89PNG\r\n\x1a\nfixture')
                return {'returncode': 0}
            with patch.object(layout_preview, 'docker', return_value=['docker', 'run', 'image']), patch.object(layout_preview, 'command', side_effect=render) as command:
                with concurrent.futures.ThreadPoolExecutor(2) as pool:
                    results = list(pool.map(lambda _: layout_preview.render_preview(root, 'run-fixture', 'chip.gds'), range(2)))
                self.assertTrue(all(row['ok'] for row in results))
                self.assertEqual(command.call_count, 1)
                self.assertEqual(sum(row['reused'] for row in results), 1)
                (root / 'chip.gds').write_bytes(b'changed-gds')
                self.assertFalse(layout_preview.render_preview(root, 'run-fixture', 'chip.gds')['reused'])
                self.assertEqual(command.call_count, 2)
                receipt = root / 'layout-preview.json'
                old = json.loads(receipt.read_text())
                old['renderer_sha256'] = 'old-background-renderer'
                receipt.write_text(json.dumps(old))
                self.assertFalse(layout_preview.render_preview(root, 'run-fixture', 'chip.gds')['reused'])
                self.assertEqual(command.call_count, 3)
                (root / 'layout.png').write_bytes(b'corrupt cached image')
                self.assertFalse(layout_preview.render_preview(root, 'run-fixture', 'chip.gds')['reused'])
                self.assertEqual(command.call_count, 4)

    def test_failed_command_cannot_reuse_an_old_image_for_changed_gds(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'chip.gds').write_bytes(b'fixture-gds')
            (root / 'layout.png').write_bytes(b'\x89PNG\r\n\x1b\nold-image')
            with patch.object(layout_preview, 'docker', return_value=['docker', 'run', 'image']), patch.object(layout_preview, 'command', return_value={'returncode': 1}):
                self.assertFalse(layout_preview.render_preview(root, 'run-fixture', 'chip.gds')['ok'])


if __name__ == '__main__':
    unittest.main()
