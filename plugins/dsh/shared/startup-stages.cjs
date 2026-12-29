'use strict';

// Checkpoints are based on completed setup work. A slow operation without
// measurable progress stays at its checkpoint until it finishes.
const stages = {
  launch: {percent:0, zh:'准备启动', text:'Preparing to start'},
  components: {percent:1, zh:'正在校验应用文件', text:'Verifying application files'},
  activation: {percent:22, zh:'正在准备工作区和会话', text:'Preparing workspaces and sessions'},
  'docker-check': {percent:25, zh:'正在检查本机 Docker', text:'Checking local Docker'},
  'docker-install': {percent:27, zh:'正在安装 Docker Desktop', text:'Installing Docker Desktop'},
  'docker-start': {percent:29, zh:'正在等待 Docker 启动，请完成首次设置', text:'Waiting for Docker. Complete the first-run prompts.'},
  'online-files': {percent:31, zh:'正在下载并校验工具链文件', text:'Downloading and verifying toolchain files'},
  'ubuntu-dependencies': {percent:40, zh:'正在安装 Ubuntu 系统依赖', text:'Installing Ubuntu system dependencies'},
  images: {percent:52, zh:'正在检查 Python 和本地 EDA 镜像', text:'Checking Python and the local EDA image'},
  'image-build': {percent:61, zh:'正在本地构建 EDA 镜像，首次构建需要较长时间', text:'Building the EDA image locally. The first build may take a while.'},
  'image-pull': {percent:61, zh:'正在准备 EDA 镜像', text:'Preparing the EDA image'},
  'image-check': {percent:69, zh:'正在核对镜像标识和平台', text:'Verifying image identity and platform'},
  verify: {percent:72, zh:'正在检查已安装的 EDA 工具', text:'Checking the installed EDA tools'},
  host: {percent:80, zh:'正在启动 ChipGO 工作区', text:'Starting the ChipGO workspace'},
  interface: {percent:86, zh:'正在加载 ChipGO 界面', text:'Loading the ChipGO interface'},
  finishing: {percent:96, zh:'正在完成启动准备', text:'Finishing startup'},
  ready: {percent:100, zh:'已就绪', text:'Ready'},
};

function toolchainFilePercent(fraction) {
  const start = stages['online-files'].percent;
  return start + Math.round((stages['ubuntu-dependencies'].percent - start - 1) * Math.min(1, Math.max(0, fraction)));
}

module.exports = {stages, toolchainFilePercent};
