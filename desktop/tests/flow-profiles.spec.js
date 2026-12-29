const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const desktop = path.resolve(__dirname, '..');
const platforms = Object.entries(require('../../engine/runner/platform-registry.cjs'));
for (const profile of [
  ...platforms.map(([, technology]) => technology.profile),
  'script-demo',
  'script-alternate',
  ...(process.env.CHIPGO_TEST_NATIVE === '1' ? ['script-optimization'] : []),
  ...(process.env.CHIPGO_TEST_SSH_TARGET ? ['script-ssh-demo'] : []),
]) {
  test('seven stages through Host API: ' + profile, async () => {
    // On Apple Silicon the Linux amd64 tools run under translation. Keep
    // the per-stage deadlines and allow the entire multi-stage test to finish.
    test.setTimeout(process.platform==='darwin' && process.arch==='arm64' && process.env.CHIPGO_EDA_IMAGE ? 2100000 : 900000);
    const [pdk, technology] = platforms.find(([, item]) => item.profile === profile) || [];
    const builtin = !!technology;
    const sky = pdk === 'sky130hd';
    const gf180 = pdk === 'gf180';
    const smallBench = builtin;
    const period = gf180 ? 80 : sky ? 30 : 40;
    const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-flow-test-')),
      project = path.join(data, 'counter');
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(project, 'counter.v'),
      smallBench ? 'module bench(input clk,input data_in,output reg data_out); reg stage; always @(posedge clk) begin stage <= data_in; data_out <= stage; end endmodule\n' :
        'module counter(input clk,input rst_n,output reg [7:0] q); always @(posedge clk) if(!rst_n) q<=0; else q<=q+1; endmodule\n',
    );
    fs.writeFileSync(
      path.join(project, 'config.json'),
      JSON.stringify({
        DESIGN_NAME: smallBench ? 'bench' : 'counter',
        CLOCK_PORT: 'clk',
        CLOCK_PERIOD: period,
        VERILOG_FILES: ['dir::counter.v'],
        // Keep the input wire of the tiny two-flop fixture below the metal antenna limit.
        DIE_AREA: gf180 ? [0, 0, 110, 110] : sky ? [0, 0, 65, 65] : builtin ? [0, 0, 62, 62] : [0, 0, 90, 90],
        CORE_AREA: gf180 ? [21, 21, 93, 93] : sky ? [10, 10, 55, 55] : builtin ? [8, 8, 54, 54] : [22, 22, 68, 68],
        PLACE_DENSITY: gf180 ? 0.4 : sky ? 0.55 : 0.5,
        ...(smallBench ? {PDK:pdk,STD_CELL_LIBRARY:technology.library,PNR_SDC_FILE:'dir::bench.sdc',SIGNOFF_SDC_FILE:'dir::bench.sdc'} : {}),
      }),
    );
    if (smallBench) fs.writeFileSync(path.join(project,'bench.sdc'),[
      `create_clock -name clk -period ${period} [get_ports clk]`,
      `set_input_delay -clock clk -max ${gf180 ? 2 : 1} [get_ports data_in]`,
      `set_input_delay -clock clk -min ${gf180 ? 1 : 0.5} [get_ports data_in]`,
      `set_output_delay -clock clk -max ${gf180 ? 2 : 1} [get_ports data_out]`,
      `set_output_delay -clock clk -min ${gf180 ? 1 : 0.5} [get_ports data_out]`,
    ].join('\n')+'\n');
    const env = {
      ...process.env,
      EDA_WORKSPACE: path.dirname(desktop),
      EDA_STUDIO_TEST_DATA: data,
      EDA_STUDIO_ACCESS: 'full-access',
      CHIPGO_FLOW_REGISTRY: path.join(desktop, 'examples/flow/registry.json'),
    };
    if (process.env.CHIPGO_TEST_NATIVE === '1' && !builtin && profile !== 'script-ssh-demo') {
      const registry = JSON.parse(fs.readFileSync(env.CHIPGO_FLOW_REGISTRY));
      for (const a of Object.values(registry.adapters))
        a.script = path.resolve(desktop, 'examples/flow', a.script);
      for (const flow of Object.values(registry.profiles)) flow.runtime = 'native';
      if (profile === 'script-alternate') {
        registry.adapters.route.repairParameters = {TEST_LEVEL: {type:'integer', min:0, max:1}};
        registry.adapters.route.probeCommand = ['{python}', '-c', [
          "import json, pathlib, sys",
          "req=json.load(open(sys.argv[1]))",
          "value=req['parameters']['TEST_LEVEL']",
          "pathlib.Path('probe.rpt').write_text(str(value))",
          "pathlib.Path('result.json').write_text(json.dumps({'metrics':[{'key':'level','value':value,'unit':'tracks','report':'probe.rpt'}]}))"
        ].join('\n')];
      }
      if (profile === 'script-optimization') {
        // Simulate an independent verifier in the private registry only.
        registry.profiles[profile] = {...registry.profiles['script-demo'], testOnly: false};
        const liberty = path.join(data, 'fixture.lib');
        fs.writeFileSync(liberty, 'fixture');
        Object.assign(registry.technologies.demo, {
          files: {liberty},
          sha256: {liberty: crypto.createHash('sha256').update('fixture').digest('hex')},
        });
        registry.adapters.route.repairParameters = {EFFORT: {type: 'integer', min: 1, max: 3}};
      }
      env.CHIPGO_FLOW_REGISTRY = path.join(data, 'native-flow.json');
      fs.writeFileSync(env.CHIPGO_FLOW_REGISTRY, JSON.stringify(registry));
    }
    const fault = profile === 'script-ssh-demo' && process.env.CHIPGO_TEST_SSH_FAULT;
    const testConfig = path.join(data, 'ssh-config');
    if (profile === 'script-ssh-demo') {
      const registry = JSON.parse(fs.readFileSync(env.CHIPGO_FLOW_REGISTRY));
      registry.sshTargets.lab = JSON.parse(process.env.CHIPGO_TEST_SSH_TARGET);
      if (process.env.CHIPGO_TEST_SSH_TECH)
        registry.technologies.demo.files = {liberty: process.env.CHIPGO_TEST_SSH_TECH};
      for (const a of Object.values(registry.adapters))
        a.script = path.resolve(desktop, 'examples/flow', a.script);
      if (fault) {
        const target = registry.sshTargets.lab;
        if (!target.configFile)
          throw Error('SSH fault test requires an isolated fixture configFile');
        fs.copyFileSync(target.configFile, testConfig);
        target.configFile = testConfig;
        const script = path.join(data, 'slow-fixture.py');
        fs.writeFileSync(
          script,
          fs
            .readFileSync(registry.adapters.synthesis.script, 'utf8')
            .replace(
              'artifacts = {}',
              "import time\n(root/'launched').open('x').close()\ntime.sleep(40)\nartifacts = {}",
            ),
        );
        registry.adapters.synthesis.script = script;
      }
      env.CHIPGO_FLOW_REGISTRY = path.join(data, 'remote-flow.json');
      fs.writeFileSync(env.CHIPGO_FLOW_REGISTRY, JSON.stringify(registry));
    }
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({
      args: [path.join(desktop, 'src/main.cjs'), ...(builtin || profile === 'script-ssh-demo' ? [] : ['--api-only'])],
      cwd: desktop,
      env,
    });
    try {
      const dir = path.join(data, 'dsh-home/eda-agent-api');
      await expect
        .poll(() => fs.existsSync(path.join(dir, 'connection.json')), {timeout: 120000})
        .toBe(true);
      const c = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
      async function req(route, body, headers = {}) {
        const r = await fetch(c.url + '/v1/' + route, {
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + fs.readFileSync(path.join(dir, 'token'), 'utf8').trim(),
            'X-EDA-Operator-Token': fs
              .readFileSync(path.join(dir, 'operator-token'), 'utf8')
              .trim(),
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
            ...headers,
          },
          body: body && JSON.stringify(body),
        });
        const v = await r.json();
        expect(r.ok, JSON.stringify(v)).toBe(true);
        return v;
      }
      async function native(method, args = {}) {
        const job = await req('ui/desktop', {method, arguments: args});
        let result;
        await expect
          .poll(
            async () => {
              result = await req('ui/desktop/jobs/' + job.jobId);
              return ['succeeded', 'failed', 'interrupted'].includes(result.status);
            },
            {timeout: 90000},
          )
          .toBe(true);
        expect(result.status, result.error?.message).toBe('succeeded');
        expect(result.result.ok).toBe(true);
        return result.result;
      }
      const {id} = await req('sessions', {cwd: project});
      const start = (name, args) => req('sessions/' + id + '/tools', {name, arguments: args});
      const wait = async (op, status = 'succeeded') => {
        let s;
        await expect
          .poll(
            async () => {
              s = await req('operations/' + op.id);
              return s.status === status || ['failed', 'interrupted'].includes(s.status);
            },
            {timeout: 180000},
          )
          .toBe(true);
        expect(s.status, JSON.stringify(s.error || s.result)?.slice(0, 600)).toBe(status);
        return s;
      };
      const call = async (name, args = {}) => (await wait(await start(name, args))).result.value;
      const catalog=(await call('eda_flow_profiles')).profiles;
      expect(catalog.map(p=>p.id)).toContain(profile);
      if (builtin) expect(catalog.find(p => p.id === profile)).toMatchObject({technology: pdk, corners: ['typical']});
      const snap = await call('task_source');
      if (builtin) {
        const config = JSON.parse(fs.readFileSync(path.join(project, 'config.json')));
        await call('project_prepare', {intent:'backend', preflight:{
          top:config.DESIGN_NAME, clock:'clk', period, pdk, config, sources:['counter.v'], sdc:'bench.sdc',
          workload:{description:'Alternate the input and check the two-stage pipeline on every cycle.', tb:[
            '`timescale 1ns/1ps', 'module tb;', '`include "capture.svh"',
            'reg clk=0,d=0; wire q; bench dut(.clk(clk),.data_in(d),.data_out(q));',
            'always #(`PERIOD_NS/2.0) clk=~clk;',
            'initial begin repeat(3) @(negedge clk); capture; repeat(32) begin',
            'd=~d; @(negedge clk); if(q!==~d) $fatal(1,"delay mismatch"); end',
            'stop_capture; $display("WORKLOAD_PASS"); $finish; end endmodule',
          ].join('\n')},
        }});
      }
      const op = await start('task_propose', {
        definition: {
          functionalSpec: smallBench ? 'Two-register input delay' : '8 bit counter',
          period,
          acceptance: 'physical-signoff',
          ...(profile === 'orfs' ? {} : {flowProfile: profile}),
          ...(profile === 'script-optimization' ? {optimization: {mode: 'timing'}} : {}),
          benchmark: {kind: snap.kind, sha256: snap.sha256},
          execution: {mode: 'physical-only', max_attempts: 2, autopilot_actions: 30},
        },
      });
      const pending = await wait(op, 'waiting_for_user');
      await req(
        'operations/' + op.id + '/answer',
        {
          questionId: pending.question.id,
          humanConfirmed: true,
          answer: {answers: [{id: 'requirements', selected: ['Confirm and run']}]},
        },
        {'X-EDA-Approval-Token': fs.readFileSync(path.join(dir, 'approval-token'), 'utf8').trim()},
      );
      await wait(op);
      if (builtin) {
        const sdc = await call('eda_sdc_prepare',{constraints:{clock:'clk',period}});
        const [driving_cell,driving_pin] = technology.defaultDriver;
        expect(sdc.parameters).toMatchObject({driving_cell,driving_pin});
      }
      if (!builtin) expect((await call('eda_preflight')).passed).toBe(true);
      let run = await call('eda_begin', {
        design: {config: builtin ? 'orfs.json' : 'config.json'},
        timeout: 300,
        minimum_memory_mib: gf180 ? 2048 : sky ? 1024 : builtin ? 4096 : 128,
      });
      expect(run.runId, JSON.stringify(run).slice(0, 700)).toBeTruthy();
      let previous = 'input',
        evidence = 'attempt-01/input-lock.json';
      const phases = [...require('../../engine/chipgo_engine/flow-stages.json').stages, 'verify'];
      let base;
      for (const stage of phases) {
        if (stage === 'route' && profile === 'script-alternate' && process.env.CHIPGO_TEST_NATIVE === '1') {
          await call('eda_review', {phase:previous,evidence_refs:[evidence], findings:'CTS checkpoint available for registered probe.',
            decision:{action:'route_probe',reason:'Measure the registered probe independently.'}});
          const args = {checkpoint:{baseline_attempt:1, checkpoint_stage:'cts'},parameters:{TEST_LEVEL:1}};
          const measurement = await call('eda_route_probe', args);
          expect(measurement.metrics[0].value).toBe(1);
          expect((await call('eda_route_probe',args)).reused).toBe(true);
        }
        await call('eda_review', {
          phase: previous,
          evidence_refs: [evidence],
          findings: 'Checked the frozen stage receipt.',
          decision:
            stage === 'verify'
              ? {action: 'verify', reason: 'Check the produced artifacts independently.'}
              : {action: 'stage', stage, reason: 'Execute the next declared stage.'},
        });
        let result;
        if (fault && stage === 'synthesis') {
          const original = await call('eda_advance', {run: run.runId});
          const query = async () => (await call('eda_status', {run: run.runId})).run;
          await expect
            .poll(async () => (await query()).remoteExecution?.state, {timeout: 60000})
            .toBe('running');
          const jobId = (await query()).remoteExecution.jobId;
          const joined = await call('eda_stage', {name: stage});
          expect(joined.originalOperationId).toBe(original.operationId);
          expect((await query()).remoteExecution.jobId).toBe(jobId);
          const config = fs.readFileSync(testConfig, 'utf8');
          fs.writeFileSync(testConfig, 'Host *\n Port 1\n' + config);
          await expect
            .poll(async () => (await query()).remoteExecution?.state, {timeout: 60000})
            .toBe('disconnected');
          if (fault === 'cancel') {
            await call('eda_cancel', {run: run.runId, reason: 'SSH disconnect fixture'});
            await expect
              .poll(async () => (await query()).remoteExecution?.state, {timeout: 30000})
              .toBe('cancel_pending');
            fs.writeFileSync(testConfig, config);
            await expect
              .poll(async () => (await query()).status, {timeout: 30000})
              .toBe('cancelled');
            expect((await query()).remoteExecution.state).toBe('cancel_confirmed');
            return;
          }
          await native('set-window', {focus: true, width: 1440, height: 900});
          for (const locale of ['zh', 'en']) {
            await native('set-locale', {locale});
            await native('navigate', {
              panel: 'workbench',
              sessionId: id,
              runId: run.runId,
              tab: 'flow',
            });
            await native('workbench-action', {action: 'refresh'});
            await native('dismiss-dialog');
            let visible;
            await expect
              .poll(
                async () => {
                  for (const win of app.windows())
                    for (const frame of win.frames()) {
                      const label = frame
                        .locator('[data-eda-flow-state]')
                        .filter({
                          hasText: locale === 'zh' ? '远端状态待确认' : 'remote state unconfirmed',
                        });
                      if (await label.isVisible()) {
                        visible = label;
                        return true;
                      }
                    }
                  return false;
                },
                {timeout: 30000},
              )
              .toBe(true);
            await expect(visible).toBeVisible();
            const shot = await native('capture');
            fs.writeFileSync(
              path.join(data, 'ssh-disconnected-' + locale + '.png'),
              Buffer.from(shot.data, 'base64'),
            );
          }
          const owned = await req('sessions/' + id);
          expect(owned.currentRun.runId).toBe(run.runId);
          expect(fs.realpathSync(owned.task.sourceFolder)).toBe(fs.realpathSync(project));
          expect(owned.currentRun.sessionId).toBe(id);
          const child = owned.runState.supervisorPid;
          expect(Number.isInteger(child) && child > 0).toBe(true);
          const {execFileSync} = require('node:child_process');
          if (process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(child), '/T', '/F'], {windowsHide: true});
          } else {
            // Only interrupt the detached group belonging to this test run.
            const command = execFileSync('ps', ['-ww', '-p', String(child), '-o', 'pgid=,command='], {encoding: 'utf8'}).trim();
            expect(child).toBeGreaterThan(1);
            expect(command.split(/\s+/, 1)[0]).toBe(String(child));
            expect(command).toContain(path.join(desktop, '../engine/runner/supervisor.mjs'));
            expect(command.endsWith('/' + run.runId + '/supervisor.json')).toBe(true);
            process.kill(-child, 'SIGKILL');
          }
          await expect
            .poll(async () => (await query()).resumeAvailable, {timeout: 30000})
            .toBe(true);
          fs.writeFileSync(testConfig, config);
          result = await call('eda_recover', {run: run.runId, resume: true});
          expect(result.reattaching).toBe(true);
          await expect
            .poll(async () => (await query()).remoteExecution?.state, {timeout: 90000})
            .toBe('finished');
          expect((await query()).remoteExecution.jobId).toBe(jobId);
          expect((await req('sessions/' + id)).currentRun.runId).toBe(run.runId);
        } else result = await call('eda_advance', {run: run.runId});
        console.log(profile, stage, result.blocked ? 'blocked' : 'advanced');
        expect(result.blocked, JSON.stringify(result).slice(0, 600)).not.toBe(true);
        let state;
        await expect
          .poll(
            async () => {
              state = (await req('sessions/' + id)).runState?.engineState;
              return !!(
                state?.failed ||
                (stage === 'verify' ? state?.current_verdict : state?.phase === stage)
              );
            },
            {timeout: 360000},
          )
          .toBe(true);
        expect(state.failed, JSON.stringify(state.stage_failure)?.slice(0, 600)).toBeFalsy();
        if (stage === 'verify') {
          expect(state.current_verdict.result_status).toBe(
            builtin || profile === 'script-optimization' ? 'PASS' : 'TEST_ONLY',
          );
          expect(state.current_verdict.acceptance_id).toBeTruthy();
          console.log(
            profile,
            state.current_verdict.result_status,
            state.current_verdict.acceptance_id,
          );
          if (profile === 'script-optimization') {
            await call('eda_review', {
              phase: 'verify',
              evidence_refs: ['attempt-01/verdict.json'],
              findings: 'Inspected the synthetic verification receipt.',
              decision: {action: 'finish', reason: 'All fixture checks passed.'},
            });
            await expect.poll(async () => (await req('sessions/' + id)).runState.status).toBe('completed');
            const summary = await call('design_summary', {input: {}});
            const snapshot = summary.pointers.active;
            if (base) {
              const comparison = await call('experiment_compare', {input: {base, snapshot}});
              expect(snapshot).not.toBe(base);
              expect(comparison.delivery.basis).toBe('matched');
              expect(comparison.delivery.delta.setupNs).toBe(0);
              expect(comparison.delivery.improvement).toBe(false);
              expect(summary.totals.refuted).toBe(1);
              return;
            }
            base = snapshot;
            const hypothesis = await call('hypothesis_propose', {input: {
              snapshot, evidence: ['E1'], changes: {EFFORT: 2},
              cause: 'Route delay limits setup margin.',
              expected: {metric: 'setupNs', minGain: 0.01},
              counterevidence: 'Setup timing already passes.',
              falsification: 'No measurable setup improvement.',
            }});
            expect(hypothesis.checkpointChoices[0]).toBe('cts');
            run = await call('experiment_fork', {input: {snapshot, hypothesis: hypothesis.id}});
            expect(run.started, JSON.stringify(run).slice(0, 600)).toBe(true);
            expect(run.checkpoint.checkpoint_stage).toBe('cts');
            const work = path.join(desktop, 'eda/.runtime/runs', run.tag, 'attempt-01');
            const config = JSON.parse(fs.readFileSync(path.join(work, 'input/config.json')));
            expect(config.adapterParameters.route.EFFORT).toBe(2);
            previous = 'cts';
            evidence = 'attempt-01/cts-execution.json';
            phases.push('route', 'extracted_sta', 'signoff', 'verify');
            continue;
          }
          if (builtin || profile === 'script-ssh-demo') {
            const work = path.join(desktop, 'eda/.runtime/runs', run.tag, 'attempt-01');
            const ctsCalls = require('../../engine/chipgo_engine/flow-stages.json').stages.flatMap((stage) => {
              const log = path.join(work, stage + '.log');
              return fs.existsSync(log)
                ? fs
                    .readFileSync(log, 'utf8')
                    .split('\n')
                    .filter((line) => line.includes('flow.sh 4_1_cts '))
                : [];
            });
            if (builtin) expect(ctsCalls).toHaveLength(1);
            else {
              const verdict = JSON.parse(fs.readFileSync(path.join(work, 'verdict.json')));
              expect(Object.keys(verdict.artifacts).sort()).toEqual([
                'constraints',
                'layout',
                'netlist',
                'parasitics',
              ]);
              for (const row of Object.values(verdict.artifacts)) {
                expect(
                  crypto
                    .createHash('sha256')
                    .update(fs.readFileSync(path.join(work, row.path)))
                    .digest('hex'),
                ).toBe(row.sha256);
              }
              const handoffs = JSON.parse(fs.readFileSync(path.join(work, 'handoffs.json')));
              expect(fs.existsSync(path.join(work, handoffs.design.path))).toBe(false);
            }
            if (builtin) {
              const verdict = JSON.parse(fs.readFileSync(path.join(work, 'verdict.json')));
              expect(verdict.verification_scope).toMatchObject({platform: pdk, timing_corners: ['typical']});
              expect(verdict).toMatchObject({timing_pass: true, physical_pass: true,
                ...(technology.capabilities.nativeLvs ? {lvs_pass: true, lvs_mode: 'full'}
                  : {lvs_pass: null, lvs_mode: 'skipped_non_native', lvs_verification: null}),
                layout_verification: {deck: technology.files.drc, violations: 0}});
              expect(fs.statSync(path.join(work, verdict.artifacts.spef.path)).size).toBeGreaterThan(0);
            }
            await native('set-window', {focus: true, width: 1440, height: 900});
            await native('dismiss-dialog');
            for (const locale of ['zh', 'en']) {
              await native('set-locale', {locale});
              await native('set-window', {width: locale === 'zh' ? 1440 : 1280, height: 900});
              await native('navigate', {
                panel: 'workbench',
                sessionId: id,
                runId: run.runId,
                tab: 'overview',
              });
              const view = (await native('view-state')).value;
              expect(view.workbench.tab).toBe('overview');
              let page;
              await expect
                .poll(
                  async () => {
                    for (const win of app.windows())
                      for (const frame of win.frames()) {
                        if (await frame.locator('[data-eda-pipeline]').count()) {
                          page = frame;
                          return true;
                        }
                      }
                    return false;
                  },
                  {timeout: 30000},
                )
                .toBe(true);
              const rows = page.locator('[data-eda-pipeline] [data-eda-stage]');
              await expect(rows).toHaveCount(7);
              expect(
                await rows.evaluateAll((items) => items.map((item) => item.dataset.edaStage)),
              ).toEqual(require('../../engine/chipgo_engine/flow-stages.json').stages);
              await expect(rows.nth(3).locator('.eda-stage-record-detail')).toHaveText(
                locale === 'zh' ? '构建时钟树并优化偏斜' : 'Build and balance the clock tree',
              );
              await expect(rows.last()).toContainText(
                locale === 'zh' ? '签核与交付' : 'Signoff and delivery',
              );
              await native('dismiss-dialog');
              await expect(rows.last()).toHaveAttribute('data-eda-stage-state', 'done');
              const badge = rows.last().locator('[data-eda-badge-state]');
              await expect(badge).toHaveAttribute('data-eda-badge-state', 'pass');
              await expect(badge).toHaveText(locale === 'zh' ? '通过' : 'Pass');
              if (profile === 'script-ssh-demo') {
                // Completing the adapter stages does not establish independent acceptance.
                const gate = page.locator('[data-eda-acceptance-rail] [data-eda-gate="acceptance"]');
                const verdict = gate.locator('[data-eda-badge-state]');
                await expect(gate).toHaveAttribute('data-eda-gate-state', 'unknown');
                await expect(verdict).toHaveAttribute('data-eda-badge-state', 'unknown');
                await expect(verdict).toHaveText(locale === 'zh' ? '未评估' : 'Not evaluated');
                await expect(verdict).toHaveAttribute('title', locale === 'zh' ? '仅接口测试' : 'Adapter test only');
                await expect(gate.locator('.eda-stage-record-detail')).toHaveText(
                  locale === 'zh' ? '已核验适配器回执与交付物' : 'Adapter receipts and deliverables checked',
                );
              }
              await native('workbench-action', {action: 'focus-section', section: 'pipeline'});
              await expect(page.locator('[role=dialog]:visible')).toHaveCount(0);
              const shot = await native('capture');
              fs.writeFileSync(
                path.join(data, 'flow-' + locale + '.png'),
                Buffer.from(shot.data, 'base64'),
              );
            }
          }
          if (builtin)
            await call('eda_review', {
              phase: 'verify',
              evidence_refs: ['attempt-01/verdict.json'],
              findings: 'Inspected independent acceptance.',
              decision: {action: 'finish', reason: 'Independent checks passed.'},
            });
          else await call('eda_cancel', {reason: 'Completed interface fixture'});
        } else {
          const evidenceResult = await call('eda_evidence', {
            run: run.runId,
            attempt: 1,
            stage,
            limit: 2,
          });
          if (!builtin) {
            expect(evidenceResult.receipts[0].stage).toBe(stage);
            if (stage === 'placement')
              expect(evidenceResult.receipts[0].tools).toEqual([
                profile === 'script-alternate' ? 'alternate-placement' : 'placement',
              ]);
          }
          evidence = 'attempt-01/' + stage + '-execution.json';
          previous = stage;
        }
      }
      if (profile === 'script-demo') {
        await expect
          .poll(async () => (await req('sessions/' + id)).runState.status, {timeout: 60000})
          .toBe('cancelled');
        const revision = await start('task_revise', {
          expected_version: 1,
          changes: {flowProfile: 'script-alternate'},
          reason: 'Replace the placement adapter for this test.',
        });
        const waiting = await wait(revision, 'waiting_for_user');
        await req(
          'operations/' + revision.id + '/answer',
          {
            questionId: waiting.question.id,
            humanConfirmed: true,
            answer: {
              answers: [{id: 'requirements_revision', selected: ['Confirm change']}],
            },
          },
          {
            'X-EDA-Approval-Token': fs
              .readFileSync(path.join(dir, 'approval-token'), 'utf8')
              .trim(),
          },
        );
        await wait(revision);
        const resumed = await call('eda_begin', {
          design: {config: builtin ? 'orfs.json' : 'config.json'},
          reuse_from: run.runId,
          minimum_memory_mib: 128,
        });
        expect(resumed.runId).toBeTruthy();
        const next = (await req('sessions/' + id)).runState.engineState;
        expect(next.physical_stage_index).toBe(2);
        expect(next.checkpoint.stage).toBe('floorplan');
        const frozen = (await req('sessions/' + id)).currentRun.begin.execution_code_sha256;
        await call('eda_cancel', {reason: 'Verified the replacement starts from placement'});
        await expect
          .poll(async () => (await req('sessions/' + id)).runState.status, {timeout: 60000})
          .toBe('cancelled');
        const recovered = await call('eda_recover', {
          run: resumed.runId,
          resume: true,
          checkpoint_stage: 'floorplan',
        });
        expect(recovered.resumed, JSON.stringify(recovered).slice(0, 300)).toBe(true);
        expect((await req('sessions/' + id)).currentRun.begin.execution_code_sha256).toBe(frozen);
        await call('eda_cancel', {reason: 'Verified recovery on the frozen engine'});
      }
    } catch (error) {
      console.error(profile, error.message);
      throw error;
    } finally {
      if (fault && fs.existsSync(testConfig))
        fs.copyFileSync(JSON.parse(process.env.CHIPGO_TEST_SSH_TARGET).configFile, testConfig);
      await app.close();
    }
  });
}
