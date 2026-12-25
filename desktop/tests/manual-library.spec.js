const {expect,test,_electron:electron}=require('@playwright/test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const connect=require('./helpers/native-api.cjs');

test('Configuration and the agent share offline manuals and user imports',async()=>{
  test.setTimeout(120000);
  const desktop=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-manuals-'));
  const project=fs.mkdtempSync(path.join(data,'design-'));
  const encoded=require('./helpers/manual-pdf.cjs')();
  fs.writeFileSync(path.join(project,'guide.pdf'),Buffer.from(encoded,'base64'));
  fs.writeFileSync(path.join(project,'guide.md'),'# Project Markdown\n\n- First check\n- Second check');
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_AUTO_LANDING:'1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
  let api;
  try{
    const page=await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    const native=async(method,args={})=>{const r=await api.native(method,args);return r.value??r;};
    const call=async(endpoint,request)=>(await api.request('/v1/ui/call',{endpoint,args:{request}})).value;
    await native('model-setup',{action:'dismiss'});
    expect((await native('workbench-health')).ok).toBe(true);
    const {workspace}=await call('workspace/create',{path:project});
    const {sessionId}=await call('session/create',{workspaceId:workspace.workspaceId});
    const tool=async(name,args)=>{
      const {id}=await api.request('/v1/sessions/'+sessionId+'/tools',{name,arguments:args});
      let result;
      await expect.poll(async()=>{result=await api.request('/v1/operations/'+id);return result.status;}).toBe('succeeded');
      return JSON.stringify(result);
    };
    await native('navigate',{panel:'workbench',tab:'history',sessionId});
    const card=page.locator('[data-eda-manual-library]');
    const action=args=>native('workbench-action',args);
    const sidebar=page.locator('[data-eda-file-sidebar]');
    const reader=sidebar.locator('[role=tabpanel]:not([hidden]) article');
    const expectPdfPage=async()=>{
      const panel=sidebar.locator('[role=tabpanel]:not([hidden]) [data-eda-render="pdf"]');
      await expect(panel).toBeVisible();
      // Check the fixture's green rectangle in the actual compositor output.
      await expect.poll(async()=>{
        const png=(await panel.screenshot()).toString('base64');
        return app.evaluate(({nativeImage},png)=>{
          const pixels=nativeImage.createFromDataURL('data:image/png;base64,'+png).toBitmap();
          let count=0;
          for(let i=0;i<pixels.length;i+=4)
            if(Math.abs(pixels[i]-89)<5 && Math.abs(pixels[i+1]-153)<5 && Math.abs(pixels[i+2]-64)<5)count++;
          return count;
        },png);
      },{timeout:15000}).toBeGreaterThan(30);
    };
    for(const [locale,width,scheme,title] of [['zh',1440,'light','工具手册'],['en',960,'dark','Tool manuals']]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:860,zoomFactor:1});
      await native('set-appearance',{theme:'glacier',colorScheme:scheme});
      await action({action:'manual-search',manualQuery:''});
      await expect(card.getByRole('heading',{name:title,exact:true})).toBeVisible();
      await expect(card.locator('li')).toHaveCount(7);
      await expect(card).not.toContainText(/导入的资料保存在本机|Imported material stays on this device/);
      await page.screenshot({path:path.join(data,locale+'-library.png')});
      await action({action:'manual-search',manualQuery:'read_vcd'});
      await expect(card.locator('li').first()).toContainText('OpenSTA');
      await action({action:'manual-open',manualId:'opensta',manualSection:'power'});
      await expect(reader).toContainText('report_activity_annotation');
      await expect(reader.locator('pre').first()).toBeVisible();
      expect(await reader.locator('pre').first().evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Cascadia');
      await expect(reader).toContainText(locale==='zh'?'未标注引脚':'unannotated pins');
      await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing]')).toHaveCount(0);
      await expect.poll(async()=>{
        const [button,pane]=await Promise.all([card.getByRole('button',{name:locale==='zh'?'添加手册':'Add manual'}).boundingBox(),sidebar.boundingBox()]);
        return button && pane && button.x+button.width<=pane.x+1;
      }).toBe(true);
      expect(await reader.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      await page.screenshot({path:path.join(data,locale+'-reader.png')});
      await native('right-sidebar',{action:'close'});

      await action({action:'manual-open',manualId:'orfs',manualSection:'intake'});
      const control='manual-chapter:orfs';
      const chapter=reader.locator(`[data-eda-select="${control}"]`);
      const trigger=chapter.getByRole('button',{name:locale==='zh'?'章节':'Chapter'});
      await expect(trigger).toHaveAttribute('aria-expanded','false');
      await action({action:'select-open',control});
      const menu=chapter.getByRole('listbox');
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('option',{selected:true})).toHaveText(locale==='zh'?'工程准入与变量':'Design intake and variables');
      await expect.poll(async()=>{
        const [button,list,pane]=await Promise.all([trigger.boundingBox(),menu.boundingBox(),sidebar.boundingBox()]);
        return button&&list&&pane&&Math.abs(button.x-list.x)<=1&&Math.abs(button.width-list.width)<=1&&
          list.y>=pane.y&&list.y+list.height<=pane.y+pane.height+1;
      }).toBe(true);
      await expect(menu).toHaveCSS('opacity','1');
      await page.screenshot({path:path.join(data,locale+'-manual-chapters.png')});
      await action({action:'select-option',control,value:'ref-0'});
      await expect(trigger).toHaveAttribute('aria-expanded','false');
      const variable=reader.locator('.eda-manual-variable').first();
      await expect(variable.locator('code')).toContainText('ABC_AREA');
      await expect(variable.locator('p')).toContainText('Strategies for Yosys');
      const [codeFont,proseFont,titleFont]=await Promise.all([
        variable.locator('code').evaluate(node=>getComputedStyle(node).fontFamily),
        variable.locator('p').evaluate(node=>getComputedStyle(node).fontFamily),
        reader.getByRole('heading').evaluate(node=>getComputedStyle(node).fontFamily),
      ]);
      expect(codeFont).toContain('Cascadia');
      expect(proseFont).toBe(titleFont);
      expect(proseFont).not.toBe(codeFont);
      expect(await reader.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await page.screenshot({path:path.join(data,locale+'-orfs-variables.png')});
      await native('right-sidebar',{action:'close'});
    }
    expect(await tool('eda_doc_read',{id:'opensta',section:'power',locale:'en'})).toContain('report_power');
    const imported=await native('manual-library',{action:'add',name:'lab.md',text:'# Capture recipe\nVerify the **LAB_WINDOW_37** signal.\n\n- Check the clock\n- Check the DUT\n\n## Sources\nOwn lab notes.'});
    expect(await tool('eda_doc_search',{query:'LAB_WINDOW_37',locale:'en'})).toContain(imported.id);
    expect(await tool('eda_doc_read',{id:imported.id,section:'s1',locale:'en'})).toContain('LAB_WINDOW_37');
    await action({action:'manual-open',manualId:imported.id});
    await expect(reader.getByRole('heading',{name:'Capture recipe'})).toBeVisible();
    await expect(reader.locator('strong')).toHaveText('LAB_WINDOW_37');
    await expect(reader.getByRole('listitem')).toHaveCount(2);
    await page.screenshot({path:path.join(data,'manual-markdown.png')});
    const legacy=await native('manual-library',{action:'add',name:'Legacy.pdf',text:'Saved plaintext'});
    await action({action:'manual-open',manualId:legacy.id});
    await expect(reader).toContainText('Saved plaintext');
    await expect(reader).toContainText('Import the original PDF');
    const pdf=await native('manual-library',{action:'import-pdf',name:'Reference.pdf',encoded});
    expect(await tool('eda_doc_read',{id:pdf.id,locale:'en'})).toContain('ChipGO PDF capture window');
    expect((await native('manual-library',{action:'original',id:pdf.id})).encoded).toBe(encoded);
    await action({action:'manual-open',manualId:pdf.id});
    await expectPdfPage();
    await page.screenshot({path:path.join(data,'manual-pdf.png')});
    const scan=await native('manual-library',{action:'import-pdf',name:'Scan.pdf',encoded:require('./helpers/manual-pdf.cjs')({textLayer:false})});
    await action({action:'manual-open',manualId:scan.id});
    await expectPdfPage();
    expect(await tool('eda_doc_read',{id:scan.id,locale:'en'})).toContain('No text layer');
    await native('navigate',{panel:'chat',sessionId});
    await native('right-sidebar',{action:'open-file',path:'guide.md'});
    await expect(sidebar.getByRole('heading',{name:'Project Markdown'})).toBeVisible();
    await native('right-sidebar',{action:'open-file',path:'guide.pdf'});
    await expectPdfPage();
    await page.screenshot({path:path.join(data,'project-pdf.png')});
    console.log('Manual library captures:',data);
  }finally {api?.close();await app.close();}
});
