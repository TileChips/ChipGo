const menus = {
  file: {
    label:['文件','File'],
    items:[
      ['new-chat','新建对话','New conversation'],
      ['open-project','打开项目文件夹…','Open project folder…'],
      ['settings','设置','Settings'],
    ],
  },
  edit: {
    label:['编辑','Edit'],
    items:[
      ['undo','撤销','Undo','Ctrl+Z'], ['redo','重做','Redo','Ctrl+Y'],
      ['cut','剪切','Cut','Ctrl+X'], ['copy','复制','Copy','Ctrl+C'],
      ['paste','粘贴','Paste','Ctrl+V'], ['select-all','全选','Select all','Ctrl+A'],
    ],
  },
  view: {
    label:['视图','View'],
    items:[
      ['chat','对话','Chat'], ['trajectory','轨迹','Trajectory'], ['workbench','设计工作台','Design workbench'],
      ['left-sidebar','切换左侧栏','Toggle left sidebar'], ['right-sidebar','切换文件侧栏','Toggle file sidebar'],
      ['zoom-in','放大界面','Zoom in'], ['zoom-out','缩小界面','Zoom out'], ['zoom-reset','重置缩放','Reset zoom'],
    ],
  },
  help: {
    label:['帮助','Help'],
    items:[['shortcuts','键盘快捷键','Keyboard shortcuts'],['feedback','意见反馈','Feedback']],
  },
};

const commands = ['back','forward',...Object.values(menus).flatMap(menu=>menu.items.map(([id])=>id))];

function installCaptionMenu(bar, invoke) {
  const root = document.documentElement;
  const localized = ([zh,en]) => root.lang.startsWith('zh')?zh:en;
  const group = document.createElement('nav');
  group.className='cm-caption-menu';
  const menu = document.createElement('div');
  menu.id='chipgo-caption-menu';
  menu.setAttribute('role','menu');
  const notice = document.createElement('div');
  notice.className='cm-caption-notice';
  notice.setAttribute('role','status');
  notice.hidden=true;
  const buttons = new Map();
  const arrows = new Map();
  let active, editor, noticeTimer;
  let state={};

  function close(restore=false) {
    if(!active)return;
    buttons.get(active).setAttribute('aria-expanded','false');
    buttons.get(active).removeAttribute('aria-controls');
    if(restore)buttons.get(active).focus();
    active=null;
    // DSH treats even a hidden [role=menu] as an active shortcut modal.
    menu.remove();
  }

  function execute(command) {
    close();
    if(editor?.isConnected)editor.focus({preventScroll:true});
    invoke({action:'run',command}).catch(()=>{
      notice.textContent=localized(['无法执行此命令。','Could not run this command.']);
      notice.hidden=false;
      clearTimeout(noticeTimer);
      noticeTimer=setTimeout(()=>{notice.hidden=true;},3500);
    });
  }

  function open(name,focus=true) {
    if(!buttons.has(name) || !bar.getClientRects().length)return;
    if(!group.contains(document.activeElement) && !menu.contains(document.activeElement))editor=document.activeElement;
    close();
    const button=buttons.get(name);
    active=name;
    button.setAttribute('aria-expanded','true');
    button.setAttribute('aria-controls',menu.id);
    menu.setAttribute('aria-label',localized(menus[name].label));
    menu.replaceChildren();
    menu.style.left=button.getBoundingClientRect().left+'px';
    for(const [command,zh,en,shortcut] of menus[name].items){
      const item=document.createElement('button');
      item.type='button';
      item.setAttribute('role','menuitem');
      item.dataset.command=command;
      item.disabled=command==='trajectory' && !state.hasSession;
      const label=document.createElement('span');
      label.textContent=localized([zh,en]);
      item.append(label);
      if(shortcut){
        const key=document.createElement('kbd');
        key.textContent=shortcut;
        item.append(key);
      }
      item.onpointerdown=event=>event.preventDefault();
      item.onclick=()=>execute(command);
      menu.append(item);
    }
    document.body.append(menu);
    if(focus)menu.querySelector('button:not(:disabled)')?.focus();
  }

  for(const [id,label,points] of [
    ['back',['后退','Go back'],'10 4 6 8 10 12'],
    ['forward',['前进','Go forward'],'6 4 10 8 6 12'],
  ]){
    const button=document.createElement('button');
    button.type='button';
    button.dataset.command=id;
    button.disabled=true;
    // Constant SVG geometry shared by the two navigation controls.
    button.innerHTML=`<svg viewBox="0 0 16 16" aria-hidden="true"><polyline points="${points}"/></svg>`;
    button.onclick=()=>{editor=document.activeElement;execute(id);};
    group.append(button);
    arrows.set(id,{button,label});
  }
  for(const name of Object.keys(menus)){
    const button=document.createElement('button');
    button.type='button';
    button.setAttribute('aria-haspopup','menu');
    button.setAttribute('aria-expanded','false');
    button.onpointerdown=event=>event.preventDefault();
    button.onclick=()=>active===name?close(true):open(name);
    button.onpointerenter=()=>{if(active && active!==name)open(name,menu.contains(document.activeElement));};
    button.onkeydown=event=>{
      if(event.key!=='ArrowDown')return;
      event.preventDefault();
      open(name);
    };
    group.append(button);
    buttons.set(name,button);
  }

  function translate(){
    group.setAttribute('aria-label',localized(['应用菜单','Application menu']));
    for(const [id,{button,label}] of arrows){
      button.title=localized(label);
      button.setAttribute('aria-label',button.title);
      button.disabled=!state[id];
    }
    for(const [name,button] of buttons)button.textContent=localized(menus[name].label);
    if(active)open(active,menu.contains(document.activeElement));
  }
  function onKey(event){
    if(event.key==='F10' && !event.shiftKey && bar.getClientRects().length){
      event.preventDefault();
      if(active)close(true);
      else {editor=document.activeElement;buttons.get('file').focus();}
      return;
    }
    if(!active){
      if(!group.contains(event.target) || !['ArrowLeft','ArrowRight'].includes(event.key))return;
      const items=[...group.querySelectorAll('button:not(:disabled)')];
      const index=items.indexOf(event.target);
      if(index>=0)items[(index+(event.key==='ArrowLeft'?items.length-1:1))%items.length].focus();
      event.preventDefault();
      return;
    }
    if(event.key==='Escape' || event.key==='Tab'){
      close(true);
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();}
      return;
    }
    if(!group.contains(event.target) && !menu.contains(event.target))return;
    if(['ArrowLeft','ArrowRight'].includes(event.key)){
      const names=[...buttons.keys()];
      open(names[(names.indexOf(active)+(event.key==='ArrowLeft'?names.length-1:1))%names.length]);
    }else if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)){
      const items=[...menu.querySelectorAll('button:not(:disabled)')];
      const index=items.indexOf(document.activeElement);
      const delta=event.key==='ArrowUp'?-1:1;
      const next=event.key==='Home'?0:event.key==='End'?items.length-1:index<0?0:(index+delta+items.length)%items.length;
      items[next]?.focus();
    }else return;
    event.preventDefault();
  }
  window.addEventListener('keydown',onKey,true);
  document.addEventListener('pointerdown',event=>{
    if(!group.contains(event.target) && !menu.contains(event.target))close();
  },true);
  window.addEventListener('blur',()=>close());
  bar.addEventListener('chipgo-caption-menu',event=>{
    close();
    if(event.detail)open(event.detail,false);
  });
  bar.addEventListener('chipgo-caption-history',event=>{state=event.detail;translate();});
  new MutationObserver(records=>{
    if(!root.hasAttribute('data-chipgo-caption'))close();
    if(records.some(record=>record.attributeName==='lang'))translate();
  }).observe(root,{attributes:true,attributeFilter:['lang','data-chipgo-caption']});
  bar.append(group);
  document.body.append(notice);
  translate();
}

module.exports={menus,commands,installCaptionMenu};
