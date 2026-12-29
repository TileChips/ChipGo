"""Admission rollback is scoped to this process's unpublished staging only."""
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from controller_runtime import discard_rejected_admission
from engine import Engine
from orfs_ssh_bridge import RemoteOrfs
from test_ssh_flow import profile
from tool_runtime import read, save


class AdmissionCleanupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.job = self.root/'runs'/'run'
        self.source = self.root/'input'
        save(self.source/'config.json', {})

    def test_checkpoint_rejection_rolls_back_staged_input_without_touching_source(self):
        with patch('orfs_adapter.OrfsAdapter.preflight', return_value={}), \
             patch('orfs_adapter.builtin_admission', return_value=(None, {}, [])), \
             patch.object(Engine, 'new_attempt', side_effect=ValueError('Checkpoint inputs changed')):
            with self.assertRaisesRegex(ValueError, 'Checkpoint inputs changed'):
                Engine(self.job, 'fixture', 'eda-harness', input_dir=self.source)
            self.assertEqual(list(self.job.parent.iterdir()), [])
            self.assertEqual(read(self.source/'config.json'), {})
            self.job.mkdir()
            with self.assertRaises(FileExistsError):
                Engine(self.job, 'fixture', 'eda-harness', input_dir=self.source)
            self.assertTrue(self.job.is_dir())

    def test_attempts_control_files_and_changed_directory_identity_prevent_cleanup(self):
        self.job.mkdir(parents=True)
        owner = self.job.stat()
        for name in ('desktop-control.json', 'attempt-01', 'events.jsonl'):
            with self.subTest(name=name):
                (self.job/name).touch()
                discard_rejected_admission(self.job, owner)
                self.assertTrue((self.job/name).exists())
                (self.job/name).unlink()
        self.job.rename(self.root/'other')
        self.job.mkdir()
        discard_rejected_admission(self.job, owner)
        self.assertTrue(self.job.exists())

    def proxy(self):
        proxy = RemoteOrfs(profile({'host':'fixture', 'root':'/remote'}), 'run')
        proxy.local = self.job
        return proxy

    def exchange(self, proxy):
        messages = [json.dumps({'action':action, 'id':i}) for i,action in enumerate(('begin','close'),1)]
        with patch('sys.stdin', iter(messages)), patch('sys.stdout', new_callable=io.StringIO) as output, \
             patch.object(proxy, 'install'):
            proxy.serve_requests()
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_rejected_upload_is_not_a_remote_action(self):
        proxy = self.proxy()
        with patch.object(proxy, 'admit', side_effect=ConnectionError('Connection closed')), \
             patch.object(proxy, 'drive') as drive:
            messages = self.exchange(proxy)
            drive.assert_not_called()
        self.assertEqual(messages[0]['error'], 'Connection closed')
        self.assertFalse(self.job.exists())

    def test_failed_remote_admission_releases_mirror_only_after_acknowledged_close(self):
        proxy = self.proxy()
        def admit(*_):
            save(self.job/'admitted-input/config.json', {})
            save(self.job/'ssh-artifacts.json', {})
        def drive(binding, pending):
            message = pending['request']
            if message['action'] == 'begin':
                return {'id':1, 'error':'Invalid checkpoint'}
            self.assertTrue(self.job.is_dir())
            return {'id':2, 'result':{'closed':True}}
        with patch.object(proxy, 'admit', side_effect=admit), patch.object(proxy, 'drive', side_effect=drive):
            self.assertEqual(self.exchange(proxy)[0]['error'], 'Invalid checkpoint')
        self.assertFalse(self.job.exists())

    def test_disconnected_ssh_admission_keeps_pending_key(self):
        proxy = self.proxy()
        with patch.object(proxy, 'admit'), patch.object(proxy, 'drive', side_effect=SystemExit(131)):
            with self.assertRaises(SystemExit):
                self.exchange(proxy)
        pending = read(self.job/'ssh-resume.json')['pending']
        self.assertEqual(pending['request']['action'], 'begin')
        self.assertTrue(pending['key'])
        owner = self.job.stat()
        record = read(self.job/'ssh-resume.json')
        discard_rejected_admission(self.job, owner, mirror_id=record['inputId'])
        self.assertEqual(read(self.job/'ssh-resume.json'), record)
