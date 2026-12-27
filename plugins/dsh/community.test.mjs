// Exercise the tarballs in an ordinary web profile outside the source tree.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {checkCompatibility} from './check-compatibility.mjs';

test(
  'a fresh stock web profile loads both installed Community plugins without Desktop',
  {timeout: 120000},
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'chipgo-community-')));
    let proc;
    t.after(async () => {
      // The Host flushes its log and projection on shutdown. Stop it before
      // removing the workspace so it cannot recreate a partial profile.
      let timer;
      try {
        if (proc && proc.exitCode === null && !proc.signalCode) {
          const closed = once(proc, 'close');
          proc.kill();
          timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
          await closed;
        }
      } finally {
        clearTimeout(timer);
        fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
      }
    });
    const {buildCommunity} = await import('./build-community.mjs');
    const packages = await buildCommunity(path.join(root, 'dist'));
    assert.equal(packages.length, 2);
    // A separate CLI lets CI exercise a different Community compatibility pin.
    const cli = process.env.CHIPGO_COMMUNITY_DSH
      ? fs.realpathSync(process.env.CHIPGO_COMMUNITY_DSH)
      : path.join(
          path.dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))),
          'lib/bin.js',
        );
    const dsh = checkCompatibility(createRequire(cli));
    const env = {
      HOME: root,
      USERPROFILE: root,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      DSH_TELEMETRY_DISABLED: '1',
      DSH_HOME: path.join(root, 'dsh'),
      EDA_WORKSPACE: path.join(root, 'workspace'),
    };
    const cwd = env.EDA_WORKSPACE;
    fs.mkdirSync(path.join(cwd, 'desktop/eda'), {recursive: true});
    fs.writeFileSync(path.join(cwd, 'desktop/eda/engine.py'), '# Workspace marker only\n');
    const args = [cli, '--profile', 'chipgo'];
    execFileSync(process.execPath, [...args, '--from-default-profile', 'web', '--dump-config'], {
      env,
      cwd,
    });
    const profile = path.join(env.DSH_HOME, 'profiles/chipgo');
    execFileSync(
      process.execPath,
      [
        process.env.npm_execpath,
        'install',
        '--prefix',
        profile,
        '--offline',
        '--ignore-scripts',
        '--no-fund',
        '--no-audit',
        ...packages,
      ],
      {cwd: root, timeout: 30000},
    );
    const scope = path.join(profile, 'node_modules/@agentic-eda');
    const agent = path.join(scope, 'dsh-plugin-eda');
    const client = path.join(scope, 'dsh-client-ui-eda');
    for (const folder of [agent, client]) {
      const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'package.json')));
      assert.equal(manifest.engines.dsh, dsh);
      assert.equal(manifest.scripts, undefined);
    }
    const {hostFingerprint} = await import(
      pathToFileURL(path.join(agent, 'plugins/dsh/agent/src/host-fingerprint.mjs'))
    );
    assert.match(hostFingerprint(), /^[a-f0-9]{64}$/);
    assert.ok(fs.existsSync(path.join(client, 'lib/client.js')));
    assert.ok(fs.existsSync(path.join(agent, 'node_modules/@chipgo/core/src/index.mjs')));
    assert.ok(!fs.existsSync(path.join(profile, 'node_modules/@deepseek-ai/dsh')));
    for (const file of fs.readdirSync(scope, {recursive: true})) {
      assert.doesNotMatch(
        file.replaceAll('\\', '/'),
        /(?:^|\/)(?:desktop|electron|\.runtime|\.env|\.npmrc|\.git)(?:\/|$)/,
      );
      // npm creates local .bin links. No installed file may point back to the checkout.
      assert.ok(fs.realpathSync(path.join(scope, file)).startsWith(scope + path.sep), file);
    }
    fs.copyFileSync(
      new URL('./community.patch.yml', import.meta.url),
      path.join(profile, 'cordis.patch.yml'),
    );
    proc = spawn(process.execPath, [...args, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let url,
      tail = '';
    function append(data) {
      tail = (tail + data).slice(-4000);
      url ||= tail.match(/dsh web:\s+(http:\/\/127\.0\.0\.1:\d+\S*)/)?.[1];
    }
    proc.stdout.on('data', append);
    proc.stderr.on('data', append);
    const log = path.join(cwd, 'desktop/eda/.runtime/dsh-host-plugin.log');
    const deadline = Date.now() + 35000;
    let events = '';
    while (Date.now() < deadline && proc.exitCode === null && !proc.signalCode) {
      if (fs.existsSync(log)) events = fs.readFileSync(log, 'utf8');
      if (
        url &&
        events.includes('EDA tools registered') &&
        fs.existsSync(path.join(cwd, 'desktop/eda/.runtime/dsh-client-state.json'))
      )
        break;
      await delay(150);
    }
    assert.ok(
      url && events.includes('EDA tools registered'),
      tail.replace(/https?:\/\/\S+/g, '[url]'),
    );
    assert.ok(
      fs.existsSync(path.join(cwd, 'desktop/eda/.runtime/dsh-client-state.json')),
      events.slice(-500),
    );
    assert.match(events, /\beda_begin\b/);
    assert.doesNotMatch(events, /\beda_doc_search\b/);
    assert.equal(fs.existsSync(path.join(env.DSH_HOME, 'eda-agent-api/connection.json')), false);
    if (process.env.CHIPGO_COMMUNITY_BROWSER) {
      const {chromium} = await import('@playwright/test');
      const browser = await chromium.launch({channel: process.env.CHIPGO_COMMUNITY_BROWSER});
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message.slice(0, 180)));
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(msg.text().slice(0, 180));
        });
        try {
          await page.goto(url, {waitUntil: 'domcontentloaded'});
          await page.waitForFunction(() => window.__EDA_DSH_CLIENT__?.active, undefined, {
            timeout: 15000,
          });
          const dialogs = page.getByRole('dialog');
          await dialogs
            .first()
            .waitFor({timeout: 3000})
            .catch(() => {});
          for (let attempt = 0; attempt < 8 && (await dialogs.count()); attempt++) {
            const proceed = dialogs.getByRole('button', {name: /^(继续|Continue)$/i}).first();
            if (await proceed.isVisible()) await proceed.click({timeout: 1000}).catch(() => {});
            else await page.keyboard.press('Escape');
            await delay(400);
          }
          await page.locator('[data-chipgo-open-workbench]').first().click({timeout: 8000});
          await page.locator('[data-eda-workbench-status=ready]').waitFor({timeout: 15000});
          assert.equal(await page.evaluate(() => typeof window.__EDA_DESKTOP__), 'undefined');
        } catch (error) {
          const summary = await page.evaluate(() => document.body.innerText.slice(0, 250));
          throw Error(
            [error.message, ...errors.slice(-5), summary]
              .join('\n')
              .replace(/https?:\/\/\S+/g, '[url]'),
          );
        }
      } finally {
        await browser.close();
      }
    }
  },
);
