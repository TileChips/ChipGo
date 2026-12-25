# ChipGO SSH 工具链

在可使用 sudo 的 Ubuntu Server 26.04 LTS x86_64 实例上运行以下命令。脚本安装 Docker 及系统依赖，从 Docker Hub 拉取 ORFS、仿真工具和 KLayout 运行环境。Nangate45 typical 和 FreePDK45 规则随 ORFS 镜像提供。服务器沿用现有 SSH 服务和密钥。

当前工具链版本为 **0.1.0**，使用仿真镜像 `v2`，包括 Icarus Verilog 13.0 和 Verilator 5.040。将本次检出的[部署脚本](deploy.sh)复制到服务器，在脚本所在目录运行以下命令。

```bash
bash deploy.sh --help
sudo bash deploy.sh --version 0.1.0 --ssh-user "$USER"
```

部署脚本按固定摘要拉取两张执行镜像，并校验 KLayout 组件的 SHA-256。它会把指定账号加入 Docker 组，该组具有主机管理员权限。重新登录 SSH 后，在工作台中选择 SSH 后端，填写已验证主机指纹的 SSH 别名和远程工作目录。部署时需要访问 Docker Hub 和 Ubuntu APT 软件源。

| 用途 | 镜像 |
| --- | --- |
| ORFS 实现与工艺库 | `docker.io/ericyexuanzhe/chipmind-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d` |
| 仿真 | `docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19` |

[SSH 配置](../../docs/zh/SSH_BACKEND.md)
