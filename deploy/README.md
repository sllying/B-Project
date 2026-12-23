# B-Project 私有部署

以下步骤适用于一台**全新的、独立的 Linux x86-64 主机**。运行环境需要 Bash、Docker Engine、Compose v2、Python 3、OpenSSL、flock、ss、awk 和 GNU tar/coreutils。构建机还需要 Git、Node.js、npm、curl 与 BuildKit。不要把已有安装当作新实例初始化。

默认仅监听 `127.0.0.1:17127`。邮箱注册不验证邮箱所有权，请将访问范围限制在受信人员的私有隧道内。服务端的人工模式和企业权限检查应保持开启。

## 从指定提交打包

在一次干净检出的仓库根目录执行以下命令。工具只归档 Git 跟踪的内容，按提交逐项核对路径、可执行位和文件内容。输出目录为 `deploy/artifacts/`，同名归档不会被覆盖。

```bash
set -euo pipefail
node deploy/assemble.mjs HEAD --archive
tree=$(git rev-parse 'HEAD^{tree}')
python3 deploy/verify-archive.py HEAD "deploy/artifacts/$tree.tar.gz"
```

## 构建应用

以下示例在同一主机上构建和安装。跨主机时应按相同版本传送镜像、`deploy/ops/` 和 `deploy/compose.yaml`，并核对摘要。请自行选择经过维护评估的 PostgreSQL 17 镜像并固定摘要。

```bash
rev=$(git rev-parse --short=12 HEAD)
docker build --platform linux/amd64 --target production \
  --build-arg BPROJECT_INSTALL_AI_CLIS=false \
  --label org.opencontainers.image.revision="$(git rev-parse HEAD)" \
  -t "b-project:$rev" .
docker pull --platform linux/amd64 postgres:17
```

## 准备浏览器推理资源

应用镜像和源码归档不包含权重。首次部署前应单独核对推理库、模型来源及使用条款。以下示例在临时目录提取固定版本的浏览器文件。对照 [model-assets.sha256](model-assets.sha256) 校验全部三项后再安装，保留各自的许可文件。模型约 397 MB，首次在浏览器使用时按需下载。

```bash
assets=$(mktemp -d)
manifest="$PWD/deploy/model-assets.sha256"
(
  cd "$assets"
  archive=$(npm pack --silent --ignore-scripts @wllama/wllama@4.1.0)
  tar -xOf "$archive" package/esm/index.js > wllama.js
  tar -xOf "$archive" package/esm/wasm/wllama.wasm > wllama.wasm
  curl -fL --proto '=https' --proto-redir '=https' -o Qwen3-0.6B-Q4_K_M.gguf \
    'https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/50968a4468ef4233ed78cd7c3de230dd1d61a56b/Qwen3-0.6B-Q4_K_M.gguf'
  sha256sum -c "$manifest"
)
```

## 仅用于首次安装

先确认项目目录 `/opt/b-project`、Compose 项目 `b-project`、卷 `b-project_home` 和 `b-project_pgdata` 均不存在，端口 17127 空闲。在同一个 Bash 会话执行，遇到任何失败应先查明原因。应用以 UID 1000 读取只读模型目录，目录和文件不应是符号链接。

```bash
base=/opt/b-project
release="$base/releases/$rev"
models="$base/models/browser-v1"
sudo mkdir -m 700 "$base"
sudo mkdir -m 700 "$base/releases" "$release" "$base/models"
sudo mkdir -m 755 "$models"
sudo install -m 644 "$assets"/{wllama.js,wllama.wasm,Qwen3-0.6B-Q4_K_M.gguf} "$models/"
sudo cp -R deploy/ops deploy/compose.yaml "$release/"
sudo bash "$release/ops/bproject" pin "b-project:$rev" postgres:17
sudo bash "$release/ops/bproject" init
sudo bash "$release/ops/bproject" prepare
sudo bash "$release/ops/bproject" check
```

`pin` 检查本地镜像并记录标识。`init` 创建独立卷和密钥。`prepare` 建立数据库角色、执行迁移、启动服务并在检查通过后切换当前版本。`check` 包含权限与匿名访问检查，仍需登录后手动验收企业隔离、邀请和浏览器推理。

在客户端使用 `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17127:127.0.0.1:17127 user@host` 建立隧道，访问 `http://127.0.0.1:17127/auth`。如需首位实例管理员，请为其保留一个尚未注册的邮箱，在主机的私密交互终端执行 `sudo bash /opt/b-project/current/ops/bproject claim`。不要在命令行、日志或仓库留下密码。

## 备份与维护

- 在录入真实业务资料前制定备份、密钥托管和恢复方案。`sudo bash /opt/b-project/current/ops/bproject backup` 会暂停应用写入，请安排维护窗口。用 `sudo bash /opt/b-project/current/ops/bproject verify <备份目录名>` 校验备份。
- 独立保护 `private/`、模型目录、对应版本的镜像和运维文件。恢复演练要在隔离环境进行，应用启动前需同时还原并核对模型与密钥。解码校验不能证明恢复成功。
- UI 和服务端应由同一提交构建。数据库迁移到 `0529_continuity` 后，保留禁写保护与历史回执，按兼容的前向修复升级。请勿降级数据库、覆盖持久卷或混用旧后端。
