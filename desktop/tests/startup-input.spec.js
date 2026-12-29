// Only the real conversation editor may accept input after the splash closes.
// Do not send a prompt to an external provider, even on a configured machine.
const {test, expect} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const launch = require('./helpers/credential-launch.cjs');
const connect = require('./helpers/native-api.cjs');

const desktop = path.resolve(__dirname, '..');
const message = 'Local startup test';
const answer = 'Local answer received';

test('startup reveals the conversation editor and sends a single request after restart', async () => {
  test.setTimeout(210000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-launch-'));
  fs.writeFileSync(path.join(data,'settings.json'), JSON.stringify({useProjectKey:false}));
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  for (const name of ['ELECTRON_RUN_AS_NODE','EDA_LLM_API_KEY','DEEPSEEK_API_KEY','OPENAI_API_KEY','NODE_USE_ENV_PROXY'])
    delete env[name];
  if (process.platform === 'darwin') env.CHIPGO_TEST_DISPLAY = 'secondary';
  const exe = process.env.EDA_TEST_EXE;
  if (exe) delete env.EDA_WORKSPACE;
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
      const app = await launch({cwd:desktop, env,
        ...(exe ? {executablePath:exe,args:[]} : {args:[path.join(desktop,'src/main.cjs')]})});
      let api;
      try {
        const page = await app.firstWindow();
        const hasExtraSurface = () => app.evaluate(({BrowserWindow}) =>
          BrowserWindow.getAllWindows()[0].contentView.children.some(child => child.webContents));
        expect(await hasExtraSurface()).toBe(false);
        await require('./helpers/surfaces.cjs').home(page);
        expect(await hasExtraSurface()).toBe(false);
        const editor = page.locator('[data-phase=hero] [contenteditable=true][role=textbox]').first();
        await expect(editor).toBeEditable();
        if (!submit) {
          api = await connect(data);
          const settings = await api.native('save-settings',{
            endpoint:'http://127.0.0.1:'+server.address().port+'/v1/chat/completions',
            model:'fixture',apiKey:'sk-local-test-only',useProjectKey:false,thinking:false,
          });
          expect(settings.ok).toBe(true);
          expect(sent).toBe(0);
        } else {
          await editor.click();
          await page.keyboard.insertText(message);
          await expect(editor).toContainText(message);
          await editor.press('Enter');
          await expect(page.getByText(answer,{exact:true}).first()).toBeVisible({timeout:90000});
          expect(sent).toBe(1);
        }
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
