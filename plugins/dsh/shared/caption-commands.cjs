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

module.exports = {menus, commands};
