// Exercise the real, sandboxed launch surface across the main document swap.
// Do not send a prompt to an external provider, even on a configured machine.
const {test, expect} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const launch = require('./helpers/credential-launch.cjs');
const connect = require('./helpers/native-api.cjs');

const desktop = path.resolve(__dirname, '..');
const draft = '启动中的草稿';
const message = 'Local startup test';
const answer = 'Local answer received';

function composer(app, fn) {
  return app.evaluate(async ({BrowserWindow}, script) => {
    const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find(
      child => child.webContents?.getURL().endsWith('/launch-composer.html'),
    );
    if (!view) return null;
    return view.webContents.executeJavaScript(script);
  }, '(' + fn.toString() + ')()');
}

test('startup accepts IME input, cancels a queue and submits once to a new chat', async () => {
  test.setTimeout(210000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-launch-'));
  fs.writeFileSync(path.join(data,'settings.json'), JSON.stringify({useProjectKey:false}));
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  for (const name of ['ELECTRON_RUN_AS_NODE','EDA_LLM_API_KEY','DEEPSEEK_API_KEY','OPENAI_API_KEY','NODE_USE_ENV_PROXY'])
    delete env[name];
  if (process.platform === 'darwin') env.CHIPGO_TEST_DISPLAY = 'secondary';
  let sent = 0;
  const server = http.createServer(async (req,res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model'}]}));
    const parts = [];
    for await (const bytes of req) parts.push(bytes);
    const body = JSON.parse(Buffer.concat(parts));
    if (body.messages?.some(m => m.role === 'user' && JSON.stringify(m.content).includes(message))) sent++;
    function chunk(delta,finish_reason) {
      return 'data: ' + JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,
        model:'fixture',choices:[{index:0,delta,finish_reason}]}) + '\n\n';
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(chunk({role:'assistant',content:answer},null) + chunk({},'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    for (const submit of [false,true]) {
      const app = await launch({cwd:desktop, env, args:[path.join(desktop,'src/main.cjs')]});
      let api;
      try {
        const page = await app.firstWindow();
        expect(page.url()).not.toContain('launch-composer.html');
        await expect.poll(() => composer(app, () => !!document.querySelector('textarea')?.placeholder),
          {intervals:[20,50],timeout:30000}).toBe(true);
        if (!submit) {
          expect(await composer(app, () => {
            const el = document.querySelector('textarea');
            el.dispatchEvent(new CompositionEvent('compositionstart'));
            el.value = '启动中的草稿';
            el.dispatchEvent(new Event('input'));
            document.getElementById('send').click();
            return el.readOnly;
          })).toBe(false);
          await page.locator('[contenteditable=true][role=textbox]').first().waitFor({timeout:90000});
          expect(await composer(app, () => {
            const el = document.querySelector('textarea');
            el.dispatchEvent(new CompositionEvent('compositionend'));
            el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
            const queued = el.readOnly;
            el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
            return queued && !el.readOnly;
          })).toBe(true);
          await expect(page.locator('[contenteditable=true][role=textbox]').first()).toHaveText(draft,{timeout:30000});
          api = await connect(data);
          const settings = await api.native('save-settings',{
            endpoint:'http://127.0.0.1:'+server.address().port+'/v1/chat/completions',
            model:'fixture',apiKey:'sk-local-test-only',useProjectKey:false,thinking:false,
          });
          expect(settings.ok).toBe(true);
          expect(sent).toBe(0);
        } else {
          expect(await composer(app, () => {
            const el = document.querySelector('textarea');
            el.value = 'Local startup test';
            el.dispatchEvent(new Event('input'));
            for (let i=0; i<2; i++) el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
            return el.readOnly;
          })).toBe(true);
          await expect(page.getByText(answer,{exact:true}).first()).toBeVisible({timeout:90000});
          expect(sent).toBe(1);
        }
        await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:30000});
        expect(await composer(app,()=>true)).toBeNull();
      } finally {
        api?.close();
        await app.close();
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(data,{recursive:true,force:true,maxRetries:3});
  }
});
