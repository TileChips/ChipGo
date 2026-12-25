'use strict';

// Checkpoints are based on completed setup work. A slow operation without
// measurable progress stays at its checkpoint until it finishes.
const stages = {
  launch: {percent:0, zh:'准备启动', text:'Preparing to start'},
  'online-files': {percent:8, zh:'正在下载并校验工具链文件', text:'Downloading and verifying toolchain files'},
  'offline-files': {percent:8, zh:'正在读取并校验离线工具链文件', text:'Reading and verifying offline toolchain files'},
  'windows-check': {percent:31, zh:'正在检查 Windows 对 WSL 2 的支持', text:'Checking Windows support for WSL 2'},
  'windows-system': {percent:32, zh:'正在启用 Windows 虚拟化和 WSL 2', text:'Enabling Windows virtualization and WSL 2'},
  'unix-unpack': {percent:32, zh:'正在解压 EDA 工具', text:'Unpacking the EDA tools'},
  'ubuntu-dependencies': {percent:40, zh:'正在安装 Ubuntu 系统依赖', text:'Installing Ubuntu system dependencies'},
  runtime: {percent:46, zh:'正在配置 EDA 运行环境', text:'Setting up the EDA runtime'},
  'wsl-import': {percent:51, zh:'正在导入 ChipGO 的 WSL 环境', text:'Importing the ChipGO WSL environment'},
  images: {percent:61, zh:'正在加载 EDA 容器镜像', text:'Loading the EDA container images'},
  verify: {percent:72, zh:'正在检查已安装的 EDA 工具', text:'Checking the installed EDA tools'},
  restart: {percent:45, zh:'请重启 Windows 以继续安装', text:'Restart Windows to continue setup'},
  host: {percent:80, zh:'正在启动 ChipGO 工作区', text:'Starting the ChipGO workspace'},
  interface: {percent:86, zh:'正在加载 ChipGO 界面', text:'Loading the ChipGO interface'},
  finishing: {percent:96, zh:'正在完成启动准备', text:'Finishing startup'},
  ready: {percent:100, zh:'已就绪', text:'Ready'},
};

function toolchainFilePercent(fraction) {
  return stages['online-files'].percent + Math.round(22 * Math.min(1, Math.max(0, fraction)));
}

module.exports = {stages, toolchainFilePercent};
