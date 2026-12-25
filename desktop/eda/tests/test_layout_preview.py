import concurrent.futures
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import layout_preview


class LayoutPreviewTests(unittest.TestCase):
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

    def test_failed_command_cannot_reuse_an_old_image_for_changed_gds(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'chip.gds').write_bytes(b'fixture-gds')
            (root / 'layout.png').write_bytes(b'\x89PNG\r\n\x1b\nold-image')
            with patch.object(layout_preview, 'docker', return_value=['docker', 'run', 'image']), patch.object(layout_preview, 'command', return_value={'returncode': 1}):
                self.assertFalse(layout_preview.render_preview(root, 'run-fixture', 'chip.gds')['ok'])


if __name__ == '__main__':
    unittest.main()
