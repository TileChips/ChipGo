import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest
import zipfile
import hashlib
import json

spec = importlib.util.spec_from_file_location('cross',Path(__file__).with_name('build-macos-cross.py'))
cross = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cross)


class MacArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = self.root/'ChipGO.app'
        for file in ['Contents/MacOS/ChipGO','Contents/Resources/host-runtime/node']:
            target = self.app/file
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(b'fixture executable')
            target.chmod(0o755)
        self.versions = self.app/'Contents/Frameworks/Electron Framework.framework/Versions'
        (self.versions/'A').mkdir(parents=True)
        (self.versions/'Current').symlink_to('A',target_is_directory=True)
        (self.app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString':'1.2.3'}))

    def test_links_and_permissions_survive(self):
        output = self.root/'app.zip'
        cross.archive_app(self.app,output)
        cross.verify_zip(output,'1.2.3')
        with self.assertRaisesRegex(RuntimeError,'version'):
            cross.verify_zip(output,'9.9.9')

    def test_escaping_link_is_rejected(self):
        (self.app/'outside').symlink_to(self.root)
        with self.assertRaisesRegex(RuntimeError,'escapes'):
            cross.archive_app(self.app,self.root/'bad.zip')

    def test_missing_execute_mode_is_rejected(self):
        (self.app/'Contents/Resources/host-runtime/node').chmod(0o644)
        output = self.root/'bad.zip'
        cross.archive_app(self.app,output)
        with self.assertRaisesRegex(RuntimeError,'permissions'):
            cross.verify_zip(output,'1.2.3')

    def test_dereferenced_framework_is_rejected(self):
        (self.versions/'Current').unlink()
        (self.versions/'Current').mkdir()
        output = self.root/'bad.zip'
        cross.archive_app(self.app,output)
        with self.assertRaises((RuntimeError,KeyError)):
            cross.verify_zip(output,'1.2.3')

    def test_cached_electron_requires_the_pinned_checksum(self):
        desktop = self.root/'desktop'
        package = desktop.parent/'node_modules/electron'; package.mkdir(parents=True)
        (package/'package.json').write_text(json.dumps({'version':'1.2.3'}))
        cache = self.root/'cache/key'; cache.mkdir(parents=True)
        name = 'electron-v1.2.3-darwin-arm64.zip'
        archive = cache/name
        with zipfile.ZipFile(archive,'w') as z:
            z.writestr('Electron.app/Contents/marker','verified original archive')
        (package/'checksums.json').write_text(json.dumps({name:hashlib.sha256(archive.read_bytes()).hexdigest()}))
        extracted = cross.cached_electron(desktop,'arm64',cache.parent)
        self.assertEqual((extracted/'Electron.app/Contents/marker').read_text(),'verified original archive')
        archive.write_bytes(b'corrupt')
        self.assertIsNone(cross.cached_electron(desktop,'arm64',cache.parent))


if __name__ == '__main__':
    unittest.main()
