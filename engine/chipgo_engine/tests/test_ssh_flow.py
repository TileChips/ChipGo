"""Transport/receipt regression plus opt-in OpenSSH Linux integration."""

import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from common import ORFS_PROFILES, read, save, sha
from ssh_flow import SSHFlow, TransportError, sftp_path
from orfs_ssh_artifacts import FINAL_ROLES, catalog, get_artifact, select_outputs, toolchain_outputs
from orfs_ssh_bridge import RemoteOrfs, TRANSFER_BATCH_BYTES
from orfs_ssh_worker import progress_delta

EXAMPLE = Path(__file__).resolve().parents[3] / 'desktop' / 'examples' / 'flow'


def profile(server):
    registry = read(EXAMPLE / 'registry.json')
    spec = registry['profiles']['script-ssh-demo']
    adapters = registry['adapters']
    for adapter in adapters.values():
        adapter['scriptContent'] = (EXAMPLE / adapter['script']).read_text(encoding='utf8')
    return {
        **spec,
        'id': 'script-ssh-demo',
        'technology': registry['technologies']['demo'],
        'adapters': adapters,
        'sshTarget': {'id': 'lab', 'python': 'python3', **server},
        'digest': 'test-frozen-profile',
    }


class ReceiptTests(unittest.TestCase):
    def test_idle_cancel_requires_remote_ack_but_not_redundant_transfer(self):
        proxy = RemoteOrfs(profile({'host':'fixture', 'root':'/remote'}), 'fixture')
        with patch.object(proxy, 'rpc', return_value={'stopped':True}) as rpc, \
                patch.object(proxy, 'sync') as sync, patch.object(proxy, 'status') as status:
            proxy.cancel({'admissionOnly':True})
            rpc.assert_called_once_with('cancel', timeout=15)
            sync.assert_not_called()
            status.assert_called_once_with('cancel_confirmed')
            proxy.cancel({'pending':{'key':'stage'}})
            sync.assert_called_once()

    def test_layout_lock_recovers_after_abrupt_exit_and_exception(self):
        from file_lock import exclusive_lock
        with tempfile.TemporaryDirectory() as folder:
            guard = Path(folder)/'.layout-view.lock'
            code = ('from file_lock import exclusive_lock; import os,sys; '
                    'ctx=exclusive_lock(sys.argv[1], cleanup=True); ctx.__enter__(); os._exit(7)')
            child = subprocess.run([sys.executable, '-c', code, str(guard)], cwd=Path(__file__).resolve().parents[1])
            self.assertEqual(child.returncode, 7)
            with self.assertRaisesRegex(ValueError, 'cancelled'):
                with exclusive_lock(guard, cleanup=True, wait=False):
                    with self.assertRaises(BlockingIOError):
                        with exclusive_lock(guard, cleanup=True, wait=False):
                            self.fail('two owners')
                    raise ValueError('cancelled')
            if os.name != 'nt':
                self.assertFalse(guard.exists())
            with exclusive_lock(guard, cleanup=True, wait=False):
                pass

    def test_locked_windows_live_log_does_not_hide_remote_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            proxy=RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local=Path(tmp)
            receipt={'id':7,'result':{'passed':True}}
            progress={'attempt':'attempt-01','cursor':'next','tail':{'source':'placement','text':'completed'}}
            proxy.ssh=MagicMock()
            busy=PermissionError('sharing violation')
            busy.winerror=5
            with patch.object(proxy,'rpc',return_value={'progress':progress,'receipt':receipt}), \
                 patch.object(proxy,'sync',return_value={}), patch.object(proxy,'queue_checkpoint_views'), \
                 patch('orfs_ssh_bridge.publish_path',side_effect=busy):
                got=proxy.drive({}, {'key':'one','request':{'id':7,'action':'advance'}})
            self.assertEqual(got,receipt)
            self.assertIsNone(proxy.live_cursor)

    def test_workbench_projection_mirrors_paths_and_geometry_without_bulk_diagnostics(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp).resolve()
            work = job/'attempt-01'
            save(work/'input/config.json', {'PDK':'nangate45','DESIGN_NAME':'top'})
            save(work/'placement-execution.json', {'returncode':0})
            save(work/'route-execution.json', {'returncode':0})
            save(work/'signoff-execution.json', {'returncode':0})
            save(work/'verdict.json', {'layout_verification':{'report':'verification-01/drc.lyrdb'}})
            logs = work/'implementation/logs/nangate45/top/base'
            logs.mkdir(parents=True)
            (logs/'3_5_place_dp.log').write_text('HPWL after 412 u\n')
            (logs/'5_1_grt.log').write_text('Final congestion report:\nTotal 300 75 25% 0 / 0 / 0\n')
            timing = work/'implementation/reports/nangate45/top/base/6_finish.rpt'
            timing.parent.mkdir(parents=True)
            timing.write_text('Startpoint: A\nEndpoint: B\n')
            db = work/'verification-01/drc.lyrdb'
            db.parent.mkdir()
            db.write_text('<r><top-cell>top</top-cell><item><cell>top</cell><category>M5</category>'
                          '<values><value>box: (1,2;3,4)</value></values></item></r>')
            rows = select_outputs(job,{})
            report = read(work/'workbench-evidence.json')
            self.assertIn('attempt-01/workbench-evidence.json',rows)
            self.assertIn(timing.relative_to(job).as_posix(),rows)
            self.assertNotIn(db.relative_to(job).as_posix(),rows)
            self.assertNotIn((logs/'5_1_grt.log').relative_to(job).as_posix(),rows)
            self.assertIn('25%',report['routingTotal'])
            self.assertIn('412',report['hpwlLine'])
            self.assertIn('box: (1,2;3,4)',report['markerItems'])
            self.assertFalse(select_outputs(job,{name:row['stamp'] for name,row in rows.items()}))

    def test_host_gauges_use_available_memory_and_cpu_deltas(self):
        from resources import host_counters
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            flow = SSHFlow(profile({'host':'fixture','root':'/remote'}))
            (root/'meminfo').write_text('MemTotal: 1000 kB\nMemAvailable: 600 kB\nMemFree: 200 kB\n')
            with patch('ssh_flow.time.monotonic',side_effect=[1,5,60]):
                for line,expected in [('cpu 10 0 5 80 5 0 0 0 2 0',None),
                                      ('cpu 30 0 10 150 10 0 0 0 5 0',25),
                                      ('cpu 35 0 10 155 10 0 0 0 5 0',None)]:
                    (root/'stat').write_text(line+'\n')
                    flow.record_host_usage(root,host_counters(root))
                    sample=read(root/'ssh-host-usage.json')
                    self.assertEqual(sample['cpuPercent'],expected)
                    self.assertEqual(sample['memoryPercent'],40)

    def test_live_poll_replays_unacknowledged_updates_and_skips_unchanged_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp).resolve()
            work = job/'attempt-01'
            report = work/'implementation/logs/nangate45/top/base/4_1_cts.json'
            save(report,{'cts__timing__setup__ws':0.6})
            log = report.with_suffix('.log')
            log.write_bytes(b'x'*10000)
            view = work/'ssh-layout-placement.json.gz'
            view.write_bytes(b'compressed fixture')
            output = work/'implementation/results/nangate45/top/base/4_1_cts.odb'
            output.parent.mkdir(parents=True)
            output.write_bytes(b'database')
            first = progress_delta(job,job,None)
            self.assertEqual(first['files'][report.relative_to(job).as_posix()],report.read_bytes().decode('utf8'))
            self.assertIn(output.name,first['files']['attempt-01/ssh-stage-outputs.json'])
            self.assertEqual(first['views'][view.relative_to(job).as_posix()]['sha256'],sha(view))
            self.assertEqual(len(first['tail']['text']),2048)
            replay = progress_delta(job,job,None)
            self.assertEqual(first,replay)
            idle = progress_delta(job,job,first['cursor'])
            self.assertEqual((idle['views'],idle['files'],idle['tail']),({},{},None))
            with log.open('ab') as stream:
                stream.write(b'final message')
            delta = progress_delta(job,job,idle['cursor'])
            self.assertTrue(delta['tail']['text'].endswith('final message'))
            self.assertEqual(delta['views'],{})

    def test_successful_stage_returns_while_viewer_owns_export_lock(self):
        from engine import Engine
        from file_lock import exclusive_lock
        engine = Engine.__new__(Engine)
        engine.flow_schema, engine.adapter = 2, None
        with tempfile.TemporaryDirectory() as tmp:
            engine.work = Path(tmp)
            with exclusive_lock(engine.work/'.layout-view.lock'), patch('layout_view.prepare') as export, patch(
                'engine.execute_stage', return_value={'passed':True}
            ):
                for stage in ('floorplan','placement','cts','route'):
                    self.assertTrue(engine.stage(stage)['passed'])
                export.assert_not_called()

    def test_completed_checkpoint_prefetch_runs_once_outside_receipt(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
        entered, release = Event(), Event()
        rows = {'files':[{'kind':'stage','stamp':'1:2',
                          'path':'attempt-01/implementation/results/nangate45/top/base/5_route.odb'}]}
        def transfer(*args):
            entered.set()
            return release.wait(5)
        with ThreadPoolExecutor(max_workers=1) as proxy.layout_pool, patch.object(proxy,'cache_checkpoint_view',side_effect=transfer) as fetch:
            try:
                proxy.queue_checkpoint_views(rows)
                self.assertTrue(entered.wait(2))
                proxy.queue_checkpoint_views(rows)
                self.assertFalse(proxy.layout_tasks[('attempt-01','route')][1].done())
                fetch.assert_called_once()
            finally:
                release.set()

    def test_transient_transport_losses_do_not_repeat_the_stage_or_discard_its_receipt(self):
        from itertools import count
        with tempfile.TemporaryDirectory() as folder:
            proxy = RemoteOrfs(profile({'host':'fixture', 'root':'/remote'}), 'fixture')
            proxy.local = Path(folder)
            request = {'id':123, 'action':'advance'}
            pending = {'key':'fixture-key', 'request':request}
            receipt = {'id':123, 'result':{'passed':True}}
            lost = TransportError('connection closed')
            # Cross the former 15-minute cutoff during both submit and sync.
            with patch('orfs_ssh_bridge.time') as clock, \
                 patch.object(proxy,'rpc',side_effect=[lost,lost,{'receipt':receipt}]) as rpc, \
                 patch.object(proxy,'sync',side_effect=[lost,lost,{}]) as sync, \
                 patch.object(proxy,'queue_checkpoint_views') as queue:
                clock.monotonic.side_effect = count(1,1801)
                self.assertEqual(proxy.drive({},pending), receipt)
            self.assertEqual([c.args[0] for c in rpc.call_args_list], ['submit','poll','poll'])
            self.assertTrue(all(c.kwargs['key'] == pending['key'] for c in rpc.call_args_list))
            self.assertEqual(sync.call_count,3)
            queue.assert_called_once_with({})
            self.assertEqual(read(proxy.local/'ssh-status.json')['state'],'finished')

    def test_restore_polls_before_replay_and_checks_receipt_identity(self):
        from itertools import count
        with tempfile.TemporaryDirectory() as folder:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}), 'fixture')
            proxy.local = Path(folder)
            pending = {'key':'fixture-key','request':{'id':9,'action':'advance'}}
            with patch.object(proxy,'rpc',return_value={'receipt':{'id':10}}) as rpc, \
                 patch.object(proxy,'sync') as sync:
                with self.assertRaisesRegex(ValueError,'receipt does not match'):
                    proxy.drive({},pending,restoring=True)
                rpc.assert_called_once_with('poll',key='fixture-key',cursor=None)
                sync.assert_not_called()
            with patch('orfs_ssh_bridge.time') as clock, \
                 patch.object(proxy,'rpc',side_effect=[{'queued':False},{'receipt':{'id':9}}]) as rpc, \
                 patch.object(proxy,'sync',return_value={}),patch.object(proxy,'queue_checkpoint_views'):
                clock.monotonic.side_effect = count(1,4)
                self.assertEqual(proxy.drive({},pending,restoring=True)['id'],9)
            self.assertEqual([c.args[0] for c in rpc.call_args_list], ['poll','submit'])
            self.assertEqual(rpc.call_args.kwargs['key'],pending['key'])

    def test_ssh_restarts_while_offline_and_resumes_original_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local = Path(tmp)
            pending = {'key':'original','request':{'id':9,'action':'advance'}}
            save(proxy.local/'ssh-resume.json', {'inputId':'frozen', 'pending':pending})
            message = json.dumps({'action':'restore','id':2,'arguments':{'remote':True}})
            offline = TransportError('connection timed out')
            with patch('sys.stdin',iter([message])), patch('builtins.print') as output, \
                 patch.object(proxy,'install',side_effect=[offline]*5+[None]), \
                 patch.object(proxy,'retry_delay') as wait, patch.object(proxy,'sync',return_value={}), \
                 patch.object(proxy,'rpc',side_effect=[{'receipt':{'id':9,'result':{}}},
                    {'receipt':{'id':0,'result':{'phase':'route'}}}]) as rpc:
                proxy.serve_requests()
            self.assertEqual(wait.call_count,5)
            self.assertEqual(rpc.call_args_list[0].args,('poll',))
            self.assertEqual(rpc.call_args_list[0].kwargs['key'],'original')
            self.assertEqual(rpc.call_args_list[1].kwargs['request']['action'],'state')
            self.assertNotIn('pending',read(proxy.local/'ssh-resume.json'))
            self.assertEqual(json.loads(output.call_args.args[0])['result']['state']['phase'],'route')

    def test_ssh_pause_and_resume_are_not_cancellation(self):
        with tempfile.TemporaryDirectory() as tmp:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local = Path(tmp)
            for action in ('pause','resume'):
                save(proxy.local/'desktop-control.json', {'action':action})
                with patch.object(proxy,'rpc',return_value={'receipt':{'id':9}}), \
                     patch.object(proxy,'cancel') as cancel, patch.object(proxy,'sync',return_value={}):
                    self.assertEqual(proxy.drive({}, {'key':'original','request':{'id':9}}),{'id':9})
                    cancel.assert_not_called()

    def test_ssh_credentials_and_host_identity_fail_closed(self):
        ssh = SSHFlow(profile({'host':'fixture','root':'/remote'}))
        for problem in (b'Permission denied (publickey)', b'Host key verification failed.'):
            with patch('ssh_flow.subprocess.run',return_value=subprocess.CompletedProcess([],255,b'',problem)):
                with self.assertRaises(ValueError):
                    ssh.process(['ssh'],'',1)
        with patch('ssh_flow.subprocess.run',return_value=subprocess.CompletedProcess([],1,b'',b'timed out')):
            with self.assertRaises(TransportError):
                ssh.process(['sftp'],'',1)

    def test_control_during_reconnect_never_resubmits(self):
        with tempfile.TemporaryDirectory() as folder:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local = Path(folder)
            def disconnect(*args,**kwargs):
                save(proxy.local/'desktop-control.json',{'action':'cancel'})
                raise TransportError('fixture')
            with patch.object(proxy,'rpc',side_effect=disconnect) as rpc,patch.object(proxy,'cancel') as cancel:
                with self.assertRaises(SystemExit) as stop:
                    proxy.drive({}, {'key':'one','request':{'id':7,'action':'advance'}})
            self.assertEqual(stop.exception.code,130)
            self.assertEqual(rpc.call_count,1)
            cancel.assert_called_once_with({})

    def test_eight_jobs_share_two_transfers_and_leave_control_available(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Lock, Event
        from file_lock import capacity_slot
        with tempfile.TemporaryDirectory() as folder:
            flows=[SSHFlow(profile({'host':'fixture','root':'/remote'})) for _ in range(8)]
            self.assertEqual(len({flow.channels for flow in flows}),1)
            busy,release,mutex = Event(),Event(),Lock()
            active = peak = 0
            def transmit(argv, *_):
                nonlocal active,peak
                self.assertIn('ControlPath=none',argv)
                with mutex:
                    active += 1
                    peak = max(peak,active)
                    if active == 2:
                        busy.set()
                try:
                    self.assertTrue(release.wait(5))
                finally:
                    with mutex:
                        active -= 1
            with ThreadPoolExecutor(max_workers=8) as pool:
                for flow in flows:
                    flow.channels=Path(folder)
                    flow.process=transmit
                futures=[pool.submit(flow.transfer,['get data']) for flow in flows]
                try:
                    self.assertTrue(busy.wait(3))
                    with capacity_slot(Path(folder),'control',3,lambda:None):
                        self.assertEqual(active,2)
                    with self.assertRaises(TransportError):
                        flows[0].receive('job/data',Path(folder)/'part',cancelled=lambda:True)
                finally:
                    release.set()
                for future in futures:
                    future.result()
            self.assertEqual(peak,2)

    def test_disconnect_stops_local_prefetch_before_pool_join_and_preserves_pending(self):
        from threading import Event
        with tempfile.TemporaryDirectory() as tmp:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}), 'fixture')
            proxy.local = Path(tmp).resolve()/'fixture'
            rows = {'files':[{'kind':'stage', 'stamp':'1:2',
                     'path':f'attempt-01/implementation/results/nangate45/top/base/{name}.odb'}
                    for name in ('2_floorplan','5_route')]}
            entered, interrupted = Event(), Event()
            stages = []
            directory = 'layout-data-' + 'a'*24
            def rpc(op, **body):
                if op == 'checkpoint-view':
                    stages.append(body['stage'])
                    return {'detail':{'directory':directory, 'format':'json'},
                            'bundle':f'attempt-01/.{directory}.tar'}
                if op == 'submit' and body['request']['id'] == 1:
                    return {'receipt':{'id':1,'result':{}}}
                self.assertEqual(op, 'submit')
                self.assertTrue(entered.wait(2))
                raise TransportError('connection closed')
            def receive(remote, target, *, cancelled, compress):
                target.write_bytes(b'partial')
                entered.set()
                for _ in range(100):
                    if cancelled():
                        interrupted.set()
                        raise TransportError('cancelled')
                    interrupted.wait(.01)
                raise ValueError('prefetch was not interrupted')
            messages = [json.dumps({'action':'advance', 'id':i}) for i in (1,2)]
            with patch('sys.stdin', iter(messages)), patch('builtins.print'), \
                 patch.object(proxy, 'retry_delay', side_effect=SystemExit(131)), patch.object(proxy, 'install'), \
                 patch.object(proxy, 'sync', return_value=rows), patch.object(proxy, 'rpc', side_effect=rpc), \
                 patch.object(proxy.ssh, 'receive', side_effect=receive) as fetch, patch.object(proxy, 'cancel') as cancel:
                with self.assertRaises(SystemExit) as stopped:
                    proxy.serve()
            self.assertEqual(stopped.exception.code, 131)
            self.assertTrue(interrupted.is_set())
            self.assertEqual(stages, ['floorplan'])
            fetch.assert_called_once()
            cancel.assert_not_called()
            self.assertFalse((proxy.local/'desktop-control.json').exists())
            self.assertEqual(read(proxy.local/'ssh-resume.json')['pending']['request']['id'], 2)
            self.assertEqual(read(proxy.local/'ssh-status.json')['state'], 'reconnecting')
            self.assertFalse((proxy.local/'attempt-01'/directory).exists())
            self.assertFalse(list((proxy.local/'attempt-01').glob('.checkpoint-view-*')))
            self.assertFalse(proxy.layout_stop.is_set())

    def test_disconnect_reaps_only_local_blocked_checkpoint_rpc(self):
        from threading import Event
        with tempfile.TemporaryDirectory() as tmp:
            proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}), 'fixture')
            proxy.local = Path(tmp).resolve()/'fixture'
            proxy.worker = '/remote/worker'
            entered = Event()
            launch = subprocess.Popen
            children, tasks = [], []
            def blocked_ssh(argv, **kwargs):
                self.assertEqual(argv[0], 'ssh')
                child = launch([sys.executable, '-c', 'import time; time.sleep(2)'], **kwargs)
                children.append(child)
                entered.set()
                return child
            def disconnect():
                tasks.append(proxy.layout_pool.submit(proxy.fetch_checkpoint_view, 'attempt-01', 'cts'))
                self.assertTrue(entered.wait(2))
                raise SystemExit(131)
            with patch.object(proxy, 'serve_requests', side_effect=disconnect), \
                 patch('ssh_flow.subprocess.Popen', side_effect=blocked_ssh), \
                 patch.object(proxy.ssh, 'receive') as receive, patch.object(proxy, 'cancel') as cancel:
                with self.assertRaises(SystemExit) as stopped:
                    proxy.serve()
            self.assertEqual(stopped.exception.code, 131)
            self.assertEqual(len(children), 1)
            self.assertNotIn(children[0].returncode, (None, 0))
            self.assertIsInstance(tasks[0].exception(), TransportError)
            cancel.assert_not_called()
            receive.assert_not_called()
            self.assertFalse((proxy.local/'desktop-control.json').exists())

    def test_interruptible_read_preserves_output_transport_errors_and_timeout(self):
        ssh = SSHFlow(profile({'host':'fixture','root':'/remote'}))
        def run(script, timeout=3):
            return ssh.process([sys.executable, '-c', script], 'probe', timeout, cancelled=lambda:False)
        self.assertEqual(run('import sys; sys.stdout.write(sys.stdin.read())'), 'probe')
        with self.assertRaisesRegex(TransportError, 'connection closed'):
            run('import sys; sys.stderr.write("connection closed"); sys.exit(255)')
        with self.assertRaisesRegex(TransportError, 'timed out'):
            run('import time; time.sleep(2)', timeout=.05)

    def test_checkpoint_lock_wait_can_stop_without_releasing_other_owner(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        from file_lock import exclusive_lock
        directory = 'layout-data-' + 'a'*24
        receipt = {'detail':{'directory':directory}, 'bundle':f'attempt-01/.{directory}.tar'}
        for name in ('.ssh-layout-cts.lock', f'.{directory}.download.lock'):
            with self.subTest(lock=name), tempfile.TemporaryDirectory() as tmp:
                proxy = RemoteOrfs(profile({'host':'fixture','root':'/remote'}), 'fixture')
                proxy.local = Path(tmp).resolve()/'fixture'
                lock = proxy.local/'attempt-01'/name
                lock.parent.mkdir(parents=True)
                waiting = Event()
                def contended(delay):
                    waiting.set()
                    proxy.layout_stop.wait(delay)
                with patch('file_lock.time') as clock, \
                     patch.object(proxy, 'rpc', return_value=receipt) as rpc, \
                     patch.object(proxy.ssh, 'receive') as receive, ThreadPoolExecutor(1) as pool:
                    clock.sleep.side_effect = contended
                    with exclusive_lock(lock):
                        task = pool.submit(proxy.fetch_checkpoint_view, 'attempt-01', 'cts')
                        self.assertTrue(waiting.wait(2))
                        proxy.layout_stop.set()
                        with self.assertRaises(TransportError):
                            task.result(timeout=1)
                    self.assertEqual(rpc.call_count, int(name.endswith('.download.lock')))
                    receive.assert_not_called()

    def test_checkpoint_view_is_verified_and_published_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve()
            proxy=RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local=root/'runs'/'fixture'
            attempt='attempt-04'
            directory='layout-data-'+'a'*24
            detail={'ok':True,'directory':directory,'geometry':'implementation/results/nangate45/top/base/4_cts.odb'}
            source=root/'summary.json.gz'
            source.write_bytes(b'geometry fixture')
            archive=root/'view.tar'
            with tarfile.open(archive,'w') as tar:
                tar.add(source,arcname=source.name)
            receipt={'detail':detail,'checkpointStamp':'1:2','bundle':f'{attempt}/.{directory}.tar',
                     'sha256':sha(archive),'bytes':archive.stat().st_size}
            with patch.object(proxy,'rpc',return_value={**receipt,'sha256':'0'*64}), patch.object(
                proxy.ssh,'receive',side_effect=lambda remote,target,**kwargs: target.write_bytes(archive.read_bytes())
            ) as receive:
                with self.assertRaisesRegex(TransportError,'geometry changed'):
                    proxy.fetch_checkpoint_view(attempt,'cts')
                self.assertFalse((proxy.local/attempt/directory).exists())
                self.assertFalse(list((proxy.local/attempt).glob('.*.lock')))
                # A crash can leave an empty partial cache and unlocked guard.
                (proxy.local/attempt/directory).mkdir()
                (proxy.local/attempt/directory/source.name).touch()
                (proxy.local/attempt/('.'+directory+'.download.lock')).touch()
                with patch.object(proxy,'rpc',return_value=receipt):
                    # Normal EOF still finishes a queued prefetch. The on-demand path reuses it.
                    catalog = {'files':[{'kind':'stage', 'stamp':receipt['checkpointStamp'],
                                         'path':attempt+'/'+detail['geometry']}]}
                    with patch.object(proxy, 'serve_requests', side_effect=lambda: proxy.queue_checkpoint_views(catalog)):
                        proxy.serve()
                    cached = read(proxy.local/attempt/'ssh-layout-cts-source.json')
                    self.assertEqual(cached['transferredBytes'],receipt['bytes'])
                    self.assertEqual(proxy.fetch_checkpoint_view(attempt,'cts')['transferredBytes'],0)
                self.assertEqual(receive.call_count,2)
            self.assertEqual((proxy.local/attempt/directory/source.name).read_bytes(),source.read_bytes())

    def test_cancel_in_progress_checkpoint_skips_retry_and_publication(self):
        with tempfile.TemporaryDirectory() as tmp:
            proxy=RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            proxy.local=Path(tmp).resolve()/'fixture'
            directory='layout-data-'+'a'*24
            row={'detail':{'directory':directory,'format':'json'},'bundle':'attempt-01/.'+directory+'.tar'}
            def interrupted(remote,target,*,cancelled,compress):
                self.assertFalse(compress)
                self.assertFalse(cancelled())
                target.write_bytes(b'partial')
                (proxy.local/'desktop-control.json').write_text('{"action":"cancel"}')
                self.assertTrue(cancelled())
                raise TransportError('cancelled')
            with patch.object(proxy,'rpc',return_value=row),patch.object(proxy.ssh,'receive',side_effect=interrupted) as receive:
                with self.assertRaisesRegex(TransportError,'cancelled'):
                    proxy.fetch_checkpoint_view('attempt-01','route')
                receive.assert_called_once()
                self.assertFalse((proxy.local/'attempt-01'/directory).exists())

    def test_builtin_orfs_mirror_keeps_only_final_outputs_and_evidence_summaries(self):
        with tempfile.TemporaryDirectory() as temp:
            job=Path(temp)
            attempt=job/'attempt-01'
            def write(relative, text='fixture'):
                file=attempt/relative
                file.parent.mkdir(parents=True,exist_ok=True)
                file.write_text(text,encoding='utf-8')
                return file
            summaries=('stages/01-synthesis/manifest.json','checkpoints/synthesis.json',
                       'implementation/logs/counter/1_synth.json','power-estimate.json',
                       'verdict.json','verification-01/lvs.json')
            deferred=('implementation/results/counter/1_synth.odb',
                      'implementation/objects/counter/1_yosys.rtlil','implementation/results/counter/route.guide',
                      'implementation/results/counter/6_final.spef','stages/01-synthesis/outputs/1_synth.log',
                      'verification-01/layout.lvsdb','verification-01/drc.lyrdb',
                      'power-work/workload/power.vcd','power-work/window.vcd','layout.png')
            for relative in (*summaries,*deferred):
                write(relative,'{}')
            roles = {}
            for role in FINAL_ROLES:
                file = write(f'input/runs/flow/final/{role}/deliverable.{role}')
                roles[role] = {'path':file.relative_to(attempt).as_posix(),'sha256':sha(file)}
            save(attempt/'physical-evidence.json',{'artifacts':roles})
            write('layout-data-'+'c'*24+'/summary.json.gz')
            selected = select_outputs(job,{})
            self.assertEqual(set(selected),{'attempt-01/'+n for n in (*summaries,'physical-evidence.json',
                             *(row['path'] for row in roles.values()))})
            self.assertEqual({row['path'] for row in catalog(job)},{'attempt-01/'+n for n in deferred})
            fetched = get_artifact(job,'attempt-01/power-work/window.vcd')
            self.assertEqual(fetched['sha256'],sha(attempt/'power-work/window.vcd'))
            with self.assertRaisesRegex(ValueError,'Invalid remote'):
                get_artifact(job,'attempt-01/../../other-run/secret')
            self.assertEqual(select_outputs(job,{name:row['stamp'] for name,row in selected.items()}),{})
            gds = roles['gds']['path']
            with (attempt/gds).open('r+b') as stream:
                stream.truncate(TRANSFER_BATCH_BYTES+1)
            self.assertNotIn('attempt-01/'+gds,select_outputs(job,{}))
            self.assertIn({'path':'attempt-01/'+gds,'kind':'final','bytes':TRANSFER_BATCH_BYTES+1},
                          [{k:row[k] for k in ('path','kind','bytes')} for row in catalog(job)])

    def test_passing_attempt_promotes_only_its_seven_verifier_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp, patch('orfs_ssh_artifacts.MAX_AUTO_DELIVERY_BYTES',4):
            job = Path(tmp)
            for number in (1,2,3):
                work = job/f'attempt-{number:02d}'
                roles = {}
                for role in FINAL_ROLES:
                    relative = f'input/runs/flow/final/{role}/top.{role}'
                    target = work/relative
                    target.parent.mkdir(parents=True)
                    target.write_bytes(b'large fixture')
                    roles[role] = {'path':relative,'sha256':sha(target),'bytes':target.stat().st_size}
                save(work/'physical-evidence.json',{'artifacts':roles})
                save(work/'verdict.json',{'passed':False,'result_status':'FAIL','artifacts':roles})
            receipt = work/'verdict.json'
            before = select_outputs(job,{})
            known = {name:row['stamp'] for name,row in before.items()}
            expected = {work.name+'/'+row['path'] for row in roles.values()}
            for status in ('TEST_ONLY','PASS','PASS_WITH_LIMITATIONS'):
                save(receipt,{'passed':True,'result_status':status,'artifacts':roles})
                selected = select_outputs(job,known)
                approved = expected if status!='TEST_ONLY' else set()
                self.assertEqual({n for n in selected if '/final/' in n},approved)
                self.assertEqual({r['path'] for r in catalog(job) if r['kind']=='final'} & expected,expected-approved)

    def test_toolchain_assets_are_transferred_once_per_version_and_content(self):
        with tempfile.TemporaryDirectory() as tmp, patch('orfs_ssh_bridge.RUNTIME',Path(tmp)):
            runtime = Path(tmp)
            bridge = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            content = b'fixed liberty bytes'
            job = runtime/'job'
            stage = job/'attempt-01/stages/01-synthesis'
            stage.mkdir(parents=True)
            asset = job/'attempt-01/stage-toolchain/platforms/liberty.lib'
            asset.parent.mkdir(parents=True)
            asset.write_bytes(content)
            save(job/'manifest.json',{'tool_identity':{'image_id':'image-version','platform':'nangate45'}})
            save(stage/'manifest.json',{'files':{'inputs/liberty.lib':{
                'source':'stage-toolchain/platforms/liberty.lib','sha256':sha(asset),
            }}})
            published = toolchain_outputs(job,{})
            original,row = next(iter(published.items()))
            tracked = {}
            def transfer(commands):
                for command in commands:
                    target = command.rsplit(' "',1)[1][:-1]
                    Path(target).write_bytes(content)
            with patch.object(bridge.ssh,'transfer',side_effect=transfer) as send:
                bridge.cache_toolchain(published,'/remote/run1',tracked)
                bridge.cache_toolchain({original.replace('01','02'):row},'/remote/run2',{})
                local = bridge.cache_directory(row['version'])/row['sha256']
                self.assertEqual(local.read_bytes(),content)
                self.assertEqual(send.call_count,1)
                self.assertIn(original,tracked)
                changed_version = {original:{**row,'version':'next-image|nangate45'}}
                bridge.cache_toolchain(changed_version,'/remote/run3',{})
                self.assertEqual(send.call_count,2)

    def test_final_receipt_sync_defers_large_deliverables_from_older_workers(self):
        with tempfile.TemporaryDirectory() as tmp, patch('orfs_ssh_bridge.RUNTIME',Path(tmp).resolve()):
            bridge = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            final = 'attempt-01/input/runs/flow/final/gds/design.gds'
            receipt = 'attempt-01/checkpoints/signoff.json'
            bridge.local.mkdir(parents=True)
            fixture = bridge.local/'fixture'
            fixture.write_bytes(b'{}')
            row = {'bytes':2,'stamp':'receipt','sha256':sha(fixture)}
            files = {'run':{final:{**row,'bytes':TRANSFER_BATCH_BYTES+1},receipt:row},
                     'cost':{},'project':{},'toolchain':{},'catalog':{'files':[],'revision':'initial'}}

            def transfer(commands):
                self.assertEqual(len(commands),1)
                self.assertIn(receipt,commands[0])
                Path(commands[0].rsplit(' "',1)[1][:-1]).write_bytes(b'{}')

            with patch.object(bridge,'rpc',return_value=files), patch.object(bridge.ssh,'transfer',side_effect=transfer):
                bridge.sync({})
            self.assertTrue((bridge.local/receipt).is_file())
            self.assertFalse((bridge.local/final).exists())
            self.assertEqual(read(bridge.local/'ssh-transfer.json')['run'],{receipt:'receipt'})
            self.assertEqual(read(bridge.local/'ssh-artifacts.json')['deferredFinal'],
                             [{'path':final,'kind':'final','bytes':TRANSFER_BATCH_BYTES+1}])

    def test_sync_uses_verdict_from_this_response_even_for_catalog_only_workers(self):
        for source in ('run','catalog','receipt'):
            with self.subTest(source=source), tempfile.TemporaryDirectory() as tmp, \
                 patch('orfs_ssh_bridge.RUNTIME',Path(tmp).resolve()), patch('orfs_ssh_bridge.MAX_AUTO_DELIVERY_BYTES',4):
                bridge = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
                remote = Path(tmp)/'source'
                rel = 'input/runs/flow/final/gds/design.gds'
                name = 'attempt-02/'+rel
                file = remote/name
                file.parent.mkdir(parents=True)
                file.write_bytes(b'layout data')
                verdict = 'attempt-02/verdict.json'
                save(remote/verdict,{'passed':True,'result_status':'PASS','artifacts':{
                    'gds':{'path':rel,'sha256':sha(file),'bytes':file.stat().st_size}}})
                def row(n):
                    f = remote/n
                    return {'path':n,'stamp':'v1','sha256':sha(f),'bytes':f.stat().st_size}
                files = {'run':{verdict:row(verdict)},'catalog':{'files':[]},
                         'project':{},'cost':{},'toolchain':{}}
                if source == 'catalog':
                    files['catalog']['files'] = [{**row(name),'kind':'final'}]
                elif source == 'run':
                    files['run'][name] = row(name)
                def rpc(action,**params):
                    if action == 'files':
                        return files
                    self.assertEqual((action,params['path']),('artifact',name))
                    return row(name)
                def transfer(commands):
                    for cmd in commands:
                        source,dest = cmd[5:-1].split('" "')
                        n = source.split('/.runtime/runs/fixture/')[1]
                        Path(dest).write_bytes((remote/n).read_bytes())
                with patch.object(bridge,'rpc',side_effect=rpc),patch.object(bridge.ssh,'transfer',side_effect=transfer):
                    bridge.sync({})
                self.assertEqual(sha(bridge.local/name),sha(file))
                self.assertEqual(read(bridge.local/'ssh-transfer.json')['run'][name],'v1')

    def test_artifact_download_resumes_and_only_publishes_verified_file(self):
        with tempfile.TemporaryDirectory() as tmp, patch('orfs_ssh_bridge.RUNTIME',Path(tmp).resolve()):
            bridge = RemoteOrfs(profile({'host':'fixture','root':'/remote'}),'fixture')
            relative = 'attempt-01/layout.gds'
            file = bridge.local/relative
            bridge.local.mkdir(parents=True)
            fixture = bridge.local/'fixture'
            fixture.write_bytes(b'remote layout')
            row = {'bytes':fixture.stat().st_size,'stamp':'one','sha256':sha(fixture),'version':'v1'}
            resumed = []

            def receive(remote, partial, *, cancelled):
                self.assertTrue(remote.endswith(relative))
                self.assertFalse(file.exists())
                if not partial.exists():
                    partial.write_bytes(b'remote ')
                    raise TransportError('SSH evidence connection closed')
                resumed.append(partial.read_bytes())
                with partial.open('ab') as stream:
                    stream.write(b'layout')

            with (patch.object(bridge,'rpc',return_value=row),
                  patch.object(bridge.ssh,'receive',side_effect=receive),patch('orfs_ssh_bridge.time.sleep')):
                result = bridge.fetch_artifact(relative)
            self.assertEqual(resumed,[b'remote '])
            self.assertEqual(file.read_bytes(),fixture.read_bytes())
            self.assertEqual(result['sha256'],sha(file))
            self.assertEqual(list((bridge.local/'.ssh-downloads').glob('*.part')),[])

    def test_bulk_sftp_does_not_borrow_the_control_connection(self):
        flow = SSHFlow(profile({'host':'fixture', 'root':'/remote', 'configFile':'host.conf'}))
        control_options = flow.options.copy()
        with tempfile.TemporaryDirectory() as folder, patch('ssh_flow.subprocess.Popen') as popen:
            child = popen.return_value.__enter__.return_value
            child.poll.return_value = child.returncode = 0
            for compress in (True, False):
                flow.receive('/remote/layout', Path(folder)/'part', cancelled=lambda:False, compress=compress)
                argv = popen.call_args.args[0]
                self.assertIn('ControlMaster=no', argv)
                self.assertIn('ControlPath=none', argv)
                self.assertIn('StrictHostKeyChecking=yes', argv)
                self.assertIn('BatchMode=yes', argv)
                self.assertIn('host.conf', argv)
                self.assertEqual(argv[-1], 'fixture')
            self.assertEqual(flow.options, control_options)

    def test_sftp_stall_aborts_resumed_transfer_without_deleting_partial(self):
        flow = SSHFlow(profile({'host':'fixture','root':'/remote'}))
        flow.parent_pid = 0
        with tempfile.TemporaryDirectory() as tmp:
            partial = Path(tmp)/'layout.part'
            partial.write_bytes(b'already received')
            child = MagicMock()
            child.__enter__.return_value = child
            child.poll.return_value = None

            def launch(argv, *, stdin, **_):
                self.assertEqual(argv[0],'sftp')
                self.assertEqual(stdin.read().decode(),
                                 f'reget {sftp_path("/remote/layout.gds")} {sftp_path(partial)}\n')
                return child

            with (patch('ssh_flow.subprocess.Popen',side_effect=launch),
                  patch('ssh_flow.time.monotonic',side_effect=[0,4,6]),
                  self.assertRaisesRegex(TransportError,'stopped making progress')):
                flow.receive('/remote/layout.gds',partial,cancelled=lambda:False,idle_timeout=5)
            child.wait.assert_called_once_with(timeout=1)
            child.kill.assert_called_once()
            self.assertEqual(partial.read_bytes(),b'already received')

    def test_helper_bundle_loads_without_the_source_checkout(self):
        flow = SSHFlow(profile({'host': 'fixture', 'root': '/test'}))
        with tempfile.TemporaryDirectory() as temp:
            for name, source in flow.sources.items():
                (Path(temp)/name).parent.mkdir(parents=True, exist_ok=True)
                (Path(temp)/name).write_text(source, encoding='utf8')
            for selected in ORFS_PROFILES:
                with self.subTest(profile=selected):
                    result = subprocess.run(
                        [sys.executable, '-I', '-c',
                         'import sys; sys.path.insert(0, sys.argv[1]); import script_flow', temp],
                        cwd=temp, env={**os.environ, 'CHIPGO_ORFS_PROFILE': selected},
                        capture_output=True, text=True, timeout=15,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)

    def test_transfer_arguments_and_download_digest(self):
        with self.assertRaises(ValueError):
            sftp_path('good\nget another')
        flow = SSHFlow(profile({'host': 'fixture', 'root': '/test', 'python': 'python3'}))
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            work = job / 'attempt-01'
            work.mkdir()
            save(job / 'ssh-binding.json', {'owner': 'a' * 32})
            f = 'steps/test/0-tool/raw.rpt'
            request = {'jobId': 'b' * 32}
            result = {
                **request,
                'files': {f: {'bytes': 4, 'sha256': '0' * 64}},
                'execution': {'returncode': 1},
            }

            def corrupt(_):
                (work / (f + '.' + request['jobId'] + '.part')).write_bytes(b'ABCD')

            with (
                patch.object(flow, 'transfer', side_effect=corrupt),
                self.assertRaisesRegex(ValueError, 'hash mismatch'),
            ):
                flow.collect(SimpleNamespace(job=job, work=work), request, result)
            self.assertFalse((work / f).exists())

    def test_recovery_queries_an_acknowledged_job_before_any_submit(self):
        flow = SSHFlow(profile({'host': 'fixture', 'root': '/test', 'python': 'python3'}))
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            work = job / 'attempt-01'
            ledger = work / 'ssh-jobs/synthesis/0-synthesis.json'
            save(ledger, {'jobId': 'b' * 32})
            ledger.with_suffix('.ack').touch()
            for cancelling in (False, True):
                if cancelling:
                    (job / 'script-cancel').touch()
                expected = 'cancel' if cancelling else 'status'

                def missing(_job, op, body, expected=expected, cancelling=cancelling):
                    self.assertEqual(op, expected)
                    self.assertTrue(body['acknowledged'])
                    return {'state': 'unknown' if cancelling else 'absent'}

                with (
                    patch.object(flow, 'rpc', side_effect=missing),
                    patch('ssh_flow.time.sleep', side_effect=InterruptedError),
                    self.assertRaises(InterruptedError),
                ):
                    flow.invoke(
                        SimpleNamespace(job=job, work=work, attempt=1),
                        'synthesis',
                        'synthesis',
                        0,
                        {},
                        0,
                    )
                self.assertEqual(
                    read(job / 'ssh-status.json')['state'],
                    'cancel_pending' if cancelling else 'unknown',
                )

    def test_remote_targets_cannot_share_incompatible_checkpoints(self):
        cfg = profile({'host': 'fixture', 'root': '/test', 'python': 'python3'})
        flow = SSHFlow(cfg)
        old = {
            'flowProfile': {
                **cfg,
                'sshTarget': {**cfg['sshTarget'], 'host': 'other-server'},
            },
            'tool_identity': {},
        }
        self.assertFalse(flow.compatible(old, {}, 'synthesis'))


@unittest.skipUnless(
    os.environ.get('CHIPGO_TEST_SSH_TARGET'),
    'Requires isolated Linux OpenSSH test target',
)
class OpenSSHTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.job = Path(self.temp.name)
        self.profile = profile(json.loads(os.environ['CHIPGO_TEST_SSH_TARGET']))
        self.flow = SSHFlow(self.profile)
        self.work = self.job / 'attempt-01'
        save(self.work / 'input/config.json', {'DESIGN_NAME': 'fixture'})
        save(
            self.work / 'input-lock.json',
            {'config.json': sha(self.work / 'input/config.json')},
        )
        self.engine = SimpleNamespace(job=self.job, work=self.work, attempt=1, timeout=20)

    def prepare(self):
        self.assertIn('checker', self.flow.preflight(self.job, 30)['versions'])
        self.flow.admit(self.engine)

    def test_adapter_transfers_derived_reports_and_interactive_layout(self):
        spec = self.profile['adapters']['synthesis']
        spec['binding'] = {
            'postprocess': dict(script='export.py',command=['{python}','{script}'],scriptContent="""
import json
from pathlib import Path
Path('paths.json').write_text(json.dumps([dict(startpoint='A',endpoint='B',slackNs=-0.1)]))
Path('markers.json').write_text(json.dumps([dict(rule='spacing',xUm=2,yUm=3)]))
Path('view.json').write_text(json.dumps(dict(version=1,units=1000,die=[0,0,5000,5000],
    instances=[['i1',10,10,20,20]])))
"""),
            'reports': [dict(file='paths.json',format='timing-paths-v1'),
                        dict(file='markers.json',format='markers-v1')],
            'layout': dict(file='view.json',format='chipgo-v1'),
        }
        self.prepare()
        result = self.flow.run_stage(self.engine, 'synthesis')
        self.assertTrue(result['passed'],result)
        step = result['steps'][0]
        self.assertEqual(len(step['observationReports']),2)
        for item in [step['postprocess'],step['layoutView'],*step['observationReports']]:
            self.assertEqual(sha(self.work / item['path']), item['sha256'])
        self.assertTrue(all(row['remoteOnly'] for row in step['artifacts'].values()))

    def test_lost_submit_response_and_interrupted_download(self):
        self.prepare()
        rpc = self.flow.rpc
        transfer = self.flow.transfer
        started = []
        downloads = []

        def lose_ack(job, op, body, *args):
            result = rpc(job, op, body, *args)
            if op == 'submit':
                started.append(body['jobId'])
                if len(started) == 1:
                    raise TransportError('test dropped submit reply')
            return result

        def lose_download(lines, *args):
            transfer(lines, *args)
            downloads.append(True)
            if len(downloads) == 1:
                raise TransportError('test interrupted collection')

        with (
            patch.object(self.flow, 'rpc', side_effect=lose_ack),
            patch.object(self.flow, 'transfer', side_effect=lose_download),
        ):
            result = self.flow.run_stage(self.engine, 'synthesis')
        self.assertTrue(result['passed'], result)
        self.assertEqual(len(started), 1)
        self.assertGreaterEqual(len(downloads), 2)
        self.assertFalse((self.work / result['artifacts']['netlist']['path']).exists())

    def test_checkpoint_validation_checks_files_on_execution_host(self):
        self.prepare()
        stage = self.flow.run_stage(self.engine, 'synthesis')
        self.assertTrue(stage['passed'], stage)
        rows = stage['artifacts']
        self.flow.validate_checkpoint(self.work, rows)
        # Point a copy of the receipt to a missing file on the isolated test host.
        wrong = {**rows, 'netlist': {**rows['netlist'], 'path': 'steps/synthesis/missing.v'}}
        with self.assertRaisesRegex(ValueError, 'missing.v'):
            self.flow.validate_checkpoint(self.work, wrong)
        changed = {**rows, 'netlist': {**rows['netlist'], 'sha256': '0' * 64}}
        with self.assertRaisesRegex(ValueError, 'netlist'):
            self.flow.validate_checkpoint(self.work, changed)
        frozen_input = {'path': 'input/config.json', 'sha256': sha(self.work/'input/config.json')}
        with self.assertRaisesRegex(ValueError, 'handoff path'):
            self.flow.validate_checkpoint(self.work, {'netlist': frozen_input})

        target = self.job/'attempt-02'
        for name in ('input/config.json', 'input-lock.json'):
            save(target/name, read(self.work/name))
        save(target/'handoffs.json', rows)
        save(target/'checkpoint-reuse.json', {'source_run': self.job.name, 'source_attempt': 1})
        candidate = SimpleNamespace(job=self.job, work=target, attempt=2, timeout=20)
        self.flow.admit(candidate)
        downstream = self.flow.run_stage(candidate, 'floorplan')
        self.assertTrue(downstream['passed'], downstream)

    def test_site_script_runs_remotely_and_changed_pin_blocks_preflight(self):
        self.prepare()
        wrapper = EXAMPLE / 'adapter.py'
        remote = self.flow.root + '/runs/' + self.flow.binding(self.job) + '/site-wrapper.py'
        self.flow.transfer(['put ' + sftp_path(wrapper) + ' ' + sftp_path(remote)])
        adapter = self.profile['adapters']['synthesis']
        adapter.pop('script')
        adapter.pop('scriptContent')
        adapter.update(remoteScript=remote, scriptSha256=sha(wrapper))
        self.job = self.job / 'site-script'
        self.work = self.job / 'attempt-01'
        save(self.work / 'input/config.json', {'DESIGN_NAME': 'fixture'})
        save(self.work / 'input-lock.json', {'config.json': sha(self.work / 'input/config.json')})
        self.engine = SimpleNamespace(job=self.job, work=self.work, attempt=1, timeout=20)
        self.prepare()
        receipt = self.flow.run_stage(self.engine, 'synthesis')
        self.assertTrue(receipt['passed'], receipt)
        adapter['scriptSha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'Frozen remote script changed'):
            self.flow.preflight(self.job / 'changed-wrapper', 30)

    def test_remote_timeout_has_a_terminal_receipt(self):
        self.profile['adapters']['synthesis']['command'] = [
            '{python}',
            '-c',
            'import time;time.sleep(30)',
        ]
        self.prepare()
        self.engine.timeout = 4
        result = self.flow.run_stage(self.engine, 'synthesis')
        self.assertEqual(result['returncode'], 124, result)
        self.assertEqual(read(self.job / 'ssh-status.json')['state'], 'finished')
        self.assertTrue((self.work / 'steps/synthesis/0-synthesis/tool.log').is_file())

    def test_zero_exit_missing_result_and_remote_pdk_pin(self):
        self.profile['adapters']['synthesis']['command'] = ['{python}', '-c', 'pass']
        self.prepare()
        receipt = self.flow.run_stage(self.engine, 'synthesis')
        self.assertFalse(receipt['passed'])
        self.assertIn('result.json', receipt['error'])
        self.assertEqual(
            read(self.work / 'steps/synthesis/0-synthesis/execution.json')['returncode'],
            0,
        )
        self.profile['technology'].update(files={'liberty': '/etc/os-release'}, sha256={'liberty': '0' * 64})
        with self.assertRaisesRegex(ValueError, 'Technology hash mismatch'):
            self.flow.preflight(self.job / 'wrong-pin', 30)

    def test_remote_license_denial_names_stage_and_tool(self):
        self.profile['adapters']['placement']['preflight'] = [
            '{python}',
            '-c',
            'raise SystemExit(9)',
        ]
        with self.assertRaisesRegex(ValueError, 'placement.*exit 9'):
            self.flow.preflight(self.job, 30)
