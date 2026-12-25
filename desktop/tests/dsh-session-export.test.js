// Pure-node tests for trajectory read/export (desktop/dsh-shell/session-export.cjs).
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {readSessionLog,renderTrajectoryMarkdown,parseEvents,sessionTitle,suggestedExportName}=require('../dsh-shell/session-export.cjs');

const tmp=prefix=>fs.mkdtempSync(path.join(os.tmpdir(),prefix));
const rm=dir=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
const SESSION_ID='session-00000000-0000-4000-8000-00000000000c';

function seedLog(home,{compressed=false,text=''}={}) {
  const dir=path.join(home,'sessions','--D-Project-Demo--',SESSION_ID);
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'session.v4.jsonl'+(compressed?'.zstd':''));
  fs.writeFileSync(file, compressed?zlib.zstdCompressSync(Buffer.from(text,'utf8')):text);
  return file;
}

test('readSessionLog reads plain and zstd session logs', () => {
  const root=tmp('eda-trajectory-read-');
  try {
    const home=path.join(root,'dsh-home');
    const text='{"type":"session","version":4,"id":"'+SESSION_ID+'"}\n';
    seedLog(home,{text});
    const plain=readSessionLog({dshHome:home,sessionId:SESSION_ID});
    assert.equal(plain.ok,true);
    assert.equal(plain.text,text);
    fs.rmSync(path.join(home,'sessions','--D-Project-Demo--',SESSION_ID),{recursive:true,force:true});
    seedLog(home,{text,compressed:true});
    const zstd=readSessionLog({dshHome:home,sessionId:SESSION_ID});
    assert.equal(zstd.ok,true);
    assert.equal(zstd.text,text);
    assert.match(zstd.name,/\.zstd$/);
  } finally {rm(root);}
});

test('readSessionLog rejects an invalid id and a missing log without leaking paths', () => {
  const root=tmp('eda-trajectory-invalid-');
  try {
    const home=path.join(root,'dsh-home');
    assert.equal(readSessionLog({dshHome:home,sessionId:'../'+SESSION_ID}).code,'invalid-session-id');
    fs.mkdirSync(path.join(home,'sessions','--D-Project-Demo--',SESSION_ID),{recursive:true});
    assert.equal(readSessionLog({dshHome:home,sessionId:SESSION_ID}).code,'session-log-missing');
  } finally {rm(root);}
});

test('trajectory export reads every appended zstd frame and rejects a broken trailing frame', () => {
  const root=tmp('eda-trajectory-frames-');
  try {
    const first=JSON.stringify({type:'session',version:4,id:SESSION_ID})+'\n';
    const next=JSON.stringify({type:'turn/end',data:{reason:{kind:'completed'}}})+'\n';
    const file=seedLog(root,{text:first,compressed:true});
    fs.appendFileSync(file,zlib.zstdCompressSync(Buffer.from(next)));
    assert.equal(readSessionLog({dshHome:root,sessionId:SESSION_ID}).text,first+next);
    fs.appendFileSync(file,Buffer.from('broken frame'));
    assert.equal(readSessionLog({dshHome:root,sessionId:SESSION_ID}).ok,false);
  } finally {rm(root);}
});

function fixtureLines() {
  return [
    {type:'session',version:4,id:SESSION_ID,createdAt:1793161926977,cwd:'D:\\demo'},
    {type:'session/title',data:{title:'演示会话'}},
    {type:'turn/start',data:{turn:1}},
    {type:'user/message',data:{content:[{type:'text',text:'请运行完整流程'}],role:'user'}},
    {type:'assistant/message',data:{step:1,message:{role:'assistant',content:[
      {type:'reasoning',text:'先检查环境'},
      {type:'text',text:'开始执行。'},
      {type:'tool-call',id:'call-1',name:'pwsh',arguments:'{"command":"ls"}'},
    ]}}},
    {type:'tool/result',data:{toolCallId:'call-1',isError:false,message:{role:'tool',content:[{type:'text',text:'a\nb'}]}}},
    {type:'tool/call',data:{callId:'call-2',name:'read',arguments:'{"file_path":"x"}'}},
    {type:'tool/result',data:{toolCallId:'call-2',isError:true,message:{role:'tool',content:[{type:'text',text:'boom'}]}}},
    {type:'todo/write',data:{todos:[{content:'检查环境',status:'completed'},{content:'运行流程',status:'in_progress'}]}},
    {type:'command/run',data:{args:'wsl.exe -- ls'}},
  ].map(value=>JSON.stringify(value)).join('\n');
}

test('renderTrajectoryMarkdown renders conversation, reasoning, tool calls/results and stats', () => {
  const {markdown,stats}=renderTrajectoryMarkdown(fixtureLines(),{sessionId:SESSION_ID,exportedAt:'2026-10-28T00:00:00.000Z',file:'C:\\sessions\\session.v4.jsonl'});
  assert.match(markdown,/^# ChipGO 会话轨迹$/m);
  assert.match(markdown,/Session: `session-00000000/);
  assert.match(markdown,/标题: 演示会话/);
  assert.match(markdown,/工作目录: `D:\\demo`/);
  assert.match(markdown,/## 第 1 轮/);
  assert.match(markdown,/👤 用户/);
  assert.match(markdown,/请运行完整流程/);
  assert.match(markdown,/🤖 助手 · step 1/);
  assert.match(markdown,/思考过程/);
  assert.match(markdown,/开始执行。/);
  assert.match(markdown,/工具调用 `pwsh`/);
  assert.match(markdown,/工具结果 `pwsh`/);
  assert.match(markdown,/工具结果 `read`/);
  assert.match(markdown,/boom/);
  assert.match(markdown,/任务清单/);
  assert.match(markdown,/\[x\] 检查环境/);
  assert.match(markdown,/执行命令/);
  assert.match(markdown,/2 次工具调用 \/ 2 个结果 \/ 1 个工具错误/);
  assert.equal(stats.toolCalls,2);
  assert.equal(stats.toolResults,2);
  assert.equal(stats.toolErrors,1);
  // The assistant message already carried call-1; the later tool/call event is not duplicated.
  assert.equal((markdown.match(/工具调用 `pwsh`/g)||[]).length,1);
});

test('renderTrajectoryMarkdown truncates oversized reasoning and tool output', () => {
  const longResult='x'.repeat(7000);
  const longReasoning='r'.repeat(3000);
  const text=[
    JSON.stringify({type:'session',version:4,id:SESSION_ID}),
    JSON.stringify({type:'assistant/message',data:{step:1,message:{content:[{type:'reasoning',text:longReasoning}]}}}),
    JSON.stringify({type:'tool/call',data:{callId:'call-x',name:'pwsh',arguments:'{}'}}),
    JSON.stringify({type:'tool/result',data:{toolCallId:'call-x',message:{content:[{type:'text',text:longResult}]}}}),
  ].join('\n');
  const {markdown}=renderTrajectoryMarkdown(text,{sessionId:SESSION_ID});
  assert.match(markdown,/思考已截断/);
  assert.match(markdown,/结果已截断，完整内容见 JSONL 导出/);
  assert.ok(markdown.length < longResult.length + longReasoning.length);
});

test('parseEvents keeps the session header and counts unparsable lines', () => {
  const parsed=parseEvents('{"type":"session","version":4,"id":"x"}\nnot json\n{"type":"user/message","data":{}}\n');
  assert.equal(parsed.header.id,'x');
  assert.equal(parsed.events.length,2);
  assert.equal(parsed.invalid,1);
});

test('trajectory export filename includes the conversation title and stays filesystem-safe', () => {
  const text = fixtureLines();
  assert.equal(sessionTitle(text), '演示会话');
  const name = suggestedExportName({text, sessionId: SESSION_ID, format: 'jsonl', exportedAt: '2026-10-30T12:34:56.000Z'});
  assert.match(name, /^ChipGO-轨迹-演示会话-00000000000c-2026-10-30-12-34-56-000Z\.jsonl$/);
  assert.doesNotMatch(name, /[<>:"/\\|?*]/);
});

test('English export localizes document labels and preserves recorded user content', () => {
  const text=fixtureLines();
  const {markdown}=renderTrajectoryMarkdown(text,{locale:'en'});
  assert.match(markdown,/^# ChipGO Trajectory$/m);
  assert.match(markdown,/Title: 演示会话/);
  assert.match(markdown,/Turn 1/);
  assert.match(markdown,/Tool result `read`.*error/);
  assert.match(markdown,/请运行完整流程/);
  assert.doesNotMatch(markdown,/DSH|工具结果|统计|思考过程/);
  assert.match(suggestedExportName({text,locale:'en'}),/^ChipGO-Trajectory-演示会话-/);
});

test('fenced tool output survives backticks in the payload', () => {
  const text=[
    JSON.stringify({type:'session',version:4,id:SESSION_ID}),
    JSON.stringify({type:'tool/call',data:{callId:'c',name:'pwsh',arguments:'{}'}}),
    JSON.stringify({type:'tool/result',data:{toolCallId:'c',message:{content:[{type:'text',text:'line\n```js\ncode\n```'}]}}}),
  ].join('\n');
  const {markdown}=renderTrajectoryMarkdown(text,{sessionId:SESSION_ID});
  assert.match(markdown,/````text/);
});

test('share exports scrub nested data, shell arguments, log text and partial events before rendering', () => {
  const {shareLog} = require('../dsh-shell/trajectory-share.cjs');
  const {renderTrajectoryMarkdown} = require('../dsh-shell/session-export.cjs');
  const input = JSON.stringify({type:'session/title',data:{
    title:'curl --api-key "sensitive text" /tmp/privateProject/rtl.v',
    params:{apiKey:'keySample',env:{SERVICE_TOKEN:'envSample'}},
    args:['--password','passSample',['C:', 'Users', 'secretName', 'rtl.v'].join(String.fromCharCode(92))],
    tool:JSON.stringify({secret:'insideSample'}), log:'Authorization: Bearer logSample\nfoo sk-abcdefg',
  }})+'\n{"incomplete":"leakSample';
  const shared=shareLog(input);
  const [event,broken]=shared.split('\n').map(JSON.parse);
  assert.equal(event.data.params.apiKey,'[REDACTED]');
  assert.equal(broken.type,'redacted-invalid-event');
  for (const result of [shared,renderTrajectoryMarkdown(shared,{sessionId:'test'}).markdown]) {
    assert.doesNotMatch(result,/sensitive text|privateProject|Sample|secretName|abcdefg/);
    assert.match(result,/REDACTED/);
  }
});
