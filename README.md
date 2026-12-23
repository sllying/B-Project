<p align="center">
  <img src="ui/public/android-chrome-192x192.png" width="72" height="72" alt="B-Project">
</p>

# B-Project

B-Project 是一套可自托管的企业协作工作台。把询价单拆成可以分工的任务，给每个任务指定执行人和验收人。员工可以用浏览器本地模型整理草稿，选择需要提请核对的事实，再由有权限的同事确认和签收。

## 从一张询价单开始

1. **建单与分工**　录入询价行，核对数量和核价依据，分派责任卡。补件、改量重开和逐行签收各自留有记录。
2. **准备草稿**　从本人有权处理的卡片挑选行和模板。可手动编辑或让本地模型改写选段。采纳前可对照原文，查看数字与限定词的变化。
3. **交接与验收**　草稿默认私有。将选定事实提交给团队核对，退回后对照两次交付的变化。重复提交按原请求核对回执，多端续写遇到版本冲突时由本人选择如何保留修改。
4. **复查依据**　按权限查阅知识版本、逐行核对记录和同一动作的积分流水。设备接入、外部助手和付费调用均需单独配置。

## 本地开发

使用 Git、Node.js 24.11 或更高版本和 pnpm 9.15.4。以下命令在仓库根目录执行。Windows 上请使用较短的检出路径并启用 Git 长路径支持。

```sh
git clone https://github.com/sllying/B-Project.git
cd B-Project
pnpm install --frozen-lockfile
pnpm --dir ui run build
```

通过 `pnpm dev` 启动开发环境，访问终端打印的本机地址。开发模式使用独立的本地配置。如需启用企业登录、私有部署与浏览器模型，请先阅读[部署说明](deploy/README.md)。不要将开发服务或免邮箱验证的注册入口暴露到公网。

下面的检查覆盖岗位草稿、账号页面、改写预览和协作请求格式。

```sh
pnpm exec vitest run --maxWorkers=1 ui/src/pages/Doubles.test.tsx ui/src/pages/Auth.test.tsx ui/src/components/doubles/DraftWorkspace.test.tsx packages/shared/src/validators/coordination.test.ts
node scripts/check-maps.mjs
```

## 源码导航

| 目录 | 内容 |
| --- | --- |
| [ui](ui/) | 浏览器工作台、任务协作、个人草稿与本地推理 |
| [server](server/) | 账号、企业权限、询价、交付验收和业务接口 |
| [packages](packages/) | 数据库迁移、共享协议、运行器与适配器 |
| [maps](maps/README.md) | 页面、权限及能力索引 |
| [deploy](deploy/README.md) | 源码打包、私有部署、备份及检查工具 |
| [desktop](desktop/README.md) | 可选的 Windows 客户端和 CSV 处理程序 |

## 分发与许可

公开仓库仅包含源码、构建资源和文档。部署密钥、用户数据、数据库备份、模型权重和签名证书由部署者自行管理。请勿在问题报告中粘贴这些内容。

项目采用 [MIT 许可](LICENSE)。上游版权、字体、图标、测试材料和各组件的许可见[第三方说明](THIRD_PARTY_NOTICES.md)。
