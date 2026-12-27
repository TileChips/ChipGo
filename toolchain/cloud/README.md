# SSH 服务器工具链

在 Ubuntu Server 26.04 LTS x86_64 上准备 Docker、Python 和一个锁定的 EDA 镜像。脚本使用现有 SSH 服务，需要访问 Ubuntu APT 镜像站和 OCI 镜像仓库。将[部署脚本](deploy.sh)复制到服务器，在脚本所在目录执行以下命令。

默认从 Docker Hub 按摘要拉取 `chipgo/chipgo-toolchain`。自建镜像站可用 `CHIPGO_EDA_REPOSITORY` 指定保存相同摘要的仓库路径。

```bash
bash deploy.sh --help
sudo bash deploy.sh --version 0.1.0 --ssh-user "$USER"
```

脚本按摘要获取一个镜像，核对本地 ID、架构、工具版本及工艺文件，并运行仿真自检。ORFS、KLayout、Verilator 和 Icarus Verilog 共用这个镜像。版本与摘要见[工具链锁文件](../../engine/chipgo_engine/orfs-lock.json)。

`--ssh-user` 会将指定用户加入 Docker 组，**该组拥有主机管理员权限**。重新连接 SSH，在工作台选择已验证主机密钥的 SSH 别名和远端工作目录。[SSH 配置](../../docs/zh/SSH_BACKEND.md)
