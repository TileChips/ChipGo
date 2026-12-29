// Manages the official `dsh web` Host process for the DSH-based shell.
// The Host serves the official web frontend and owns sessions/tools; the
// Electron shell only supervises it and loads the served URL.
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const readline = require('node:readline');

const URL_PATTERN = /dsh web:\s+(http:\/\/\S+)/;

class DshHost {
  constructor({bin, profile, patch, env, logFile, onExit, onNativeRequest, onRuntimeRequest, uiText = (zh) => zh, executable = process.execPath, bootstrap = path.join(__dirname, 'host-bootstrap.cjs')}) {
    Object.assign(this, {bin, profile, patch, env, logFile, onExit, onNativeRequest, onRuntimeRequest, uiText, executable, bootstrap});
    this.proc = null;
    this.url = null;
    this.stderr = '';
    this.stopping = false;
    fs.mkdirSync(path.dirname(logFile), {recursive: true});
  }

  async start(timeoutMs = 120000) {
    if (this.proc) throw Error(this.uiText('工作台服务已在运行', 'The workbench service is already running'));
    this.stopping = false;
    const args = [
      '--require', this.bootstrap,
      this.bin,
      '--profile', this.profile,
      '--patch', this.patch,
      '--no-open', '--port', '0', '--host', '127.0.0.1',
    ];
    this.url = null;
    this.stderr = '';
    const maxLogBytes = 2 * 1024 * 1024;
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > maxLogBytes) {
        fs.renameSync(this.logFile, this.logFile + '.1');
      }
    } catch {}
    const log = fs.createWriteStream(this.logFile, {flags: 'a'});
    log.write(`\n=== ${new Date().toISOString()} starting dsh web ===\n`);
    this.proc = spawn(this.executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: this.env,
    });
    const child = this.proc;
    child.on('message', message => {
      if (message?.type === 'chipgo-runtime-request' && this.onRuntimeRequest &&
          typeof message.id === 'string' && /^[a-f0-9-]{36}$/.test(message.id) && !this.stopping && this.proc === child) {
        const reply = result => {
          if (this.proc !== child || this.stopping || !child.connected) return;
          // A closing Host can disconnect between the check and the IPC write.
          child.send({type:'chipgo-runtime-result', id:message.id, ...result}, () => {});
        };
        void Promise.resolve().then(this.onRuntimeRequest)
          .then(env => reply({env}), error => reply({error:error.message || 'EDA setup failed'}));
      }
      if (message?.type === 'eda-desktop-api') Promise.resolve(this.onNativeRequest?.(message)).catch(error => log.write('[desktop-api] ' + error.message + '\n'));
    });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(this.uiText(`工作台服务启动超时（${Math.round(timeoutMs / 1000)} 秒）`, `Workbench service startup timed out after ${Math.round(timeoutMs / 1000)} seconds`))), timeoutMs);
      const fail = error => {clearTimeout(timer); reject(error);};
      this._settleReady = value => {clearTimeout(timer); resolve(value);};
      this._failReady = fail;
      this._readyTimer = timer;
      this._onHostLine = line => {
        if (this.url) return;
        const match = line.match(URL_PATTERN);
        if (match) {
          const url = new URL(match[1]);
          if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) return;
          this.url = url.href; this._settleReady(this.url);
        }
      };
    });
    const secrets = ['EDA_LLM_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'EDA_HARNESS_KEY']
      .map(key => this.env?.[key]).filter(Boolean);
    const redact = line => {
      for (const secret of secrets) line = line.replaceAll(secret, '<redacted>');
      return line.replace(/token=[^&\s]+/gi, 'token=<redacted>');
    };
    // stdout is a byte stream, not a sequence of complete lines/URLs.
    const lines = readline.createInterface({input: this.proc.stdout, crlfDelay: Infinity});
    lines.on('line', line => {
      log.write(redact(line) + '\n');
      try { this._onHostLine?.(line); } catch (error) { this._failReady?.(error); }
    });
    const errors = readline.createInterface({input: this.proc.stderr, crlfDelay: Infinity});
    errors.on('line', line => {
      const text = redact(line) + '\n';
      this.stderr = (this.stderr + text).slice(-32000);
      log.write(text);
    });
    this.proc.once('error', error => {
      log.write(`[spawn error] ${error.message}\n`);
      this._failReady?.(Error(this.uiText('无法启动工作台服务：', 'Could not start the workbench service: ') + error.message));
    });
    this.proc.once('close', (code, signal) => {
      log.write(`\n=== dsh web exited code=${code} signal=${signal} ===\n`);
      log.end();
      lines.close();
      errors.close();
      clearTimeout(this._readyTimer);
      if (!this.url) this._failReady?.(Error(this.uiText(`工作台服务启动失败（退出码 ${code}）`, `Workbench service failed to start (exit code ${code})`)));
      const wasStopping = this.stopping;
      this.proc = null;
      if (!wasStopping && this.url) this.onExit?.({code, signal, stderr: this.stderr.slice(-4000), url: this.url});
    });
    try { this.url = await ready; }
    catch (error) { await this.stop({timeoutMs: 1000}); throw error; }
    return this.url;
  }

  openTrial(id) {
    return this.componentControl('component-healthy','component-open',id);
  }

  async componentControl(type, responseType, id) {
    const child=this.proc;
    if (!child?.connected) throw Error('TRIAL_HOST_DISCONNECTED');
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(Error('TRIAL_HOST_TIMEOUT')),5000);
      const ack=message=>{
        if(message?.type===responseType && message.id===id) finish();
      };
      const exit=()=>finish(Error('TRIAL_HOST_DISCONNECTED'));
      function finish(error) {
        clearTimeout(timer);
        child.off('message',ack);
        child.off('close',exit);
        if (error) reject(error); else resolve();
      }
      child.on('message',ack);
      child.once('close',exit);
      child.send({type,id},error=>{if(error)finish(error);});
    });
  }

  async stop({timeoutMs = 8000} = {}) {
    this.stopping = true;
    const proc = this.proc;
    if (!proc) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try {proc.kill('SIGKILL');} catch {}
        resolve();
      }, timeoutMs);
      proc.once('close', () => {clearTimeout(timer); resolve();});
      try {proc.kill('SIGTERM');} catch {clearTimeout(timer); resolve();}
    });
    this.proc = null;
  }

  async restart() {
    await this.stop();
    this.stopping = false;
    return this.start();
  }

  get running() {return !!this.proc && !this.proc.killed;}
  get logPath() {return this.logFile;}
}

module.exports = {DshHost};
