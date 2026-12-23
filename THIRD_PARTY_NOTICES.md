# B-Project · 第三方版权与许可

## 上游源码

B-Project 是基于 [Paperclip](https://github.com/paperclipai/paperclip) 的独立衍生版本。最初导入的上游版本为 [39ab339](https://github.com/paperclipai/paperclip/commit/39ab339c76103f7731d7c6a9e81910985f3516a5)。

Copyright (c) 2025 Paperclip AI. 上游的 MIT 许可与版权声明保留在 [LICENSE](LICENSE)。本仓库对工作台、企业权限、询价与核价、岗位草稿、人工验收、设备接入和部署方式进行了修改，并将前后端、运维与桌面端合并为单一源码工作区。此版本由独立维护者发布。

部分包名、环境变量、数据库标识、兼容接口和缓存路径保留了原有名称。它们用于依赖解析、数据兼容或标识所接入的产品。各商标和产品名称归各自权利人所有，出现相关名称不表示获得背书或商标授权。

## 随源码保留的材料

下表列出需独立查阅的声明。再分发相应内容时请一并保留适用的许可、版权和修改说明。

| 内容 | 来源和许可文件 |
| --- | --- |
| UI 中的 Inter 和 Paper Mono | [字体来源](ui/public/fonts/NOTICE.md) · [Inter OFL](ui/public/fonts/Inter-OFL.txt) · [Paper Mono OFL](ui/public/fonts/PaperMono-OFL.txt) |
| 任务视图中的 Inter、Noto Sans Symbols 2 和 DejaVu | [字体声明、来源与修改](packages/paperclip-runner/devtools/issue-thread/src/fonts/NOTICE.md) · [Inter OFL](packages/paperclip-runner/devtools/issue-thread/src/fonts/Inter-OFL.txt) · [Noto OFL](packages/paperclip-runner/devtools/issue-thread/src/fonts/NotoSansSymbols2-OFL.txt) |
| 适配器与应用标识 | [Lobe Icons 来源与修改](ui/public/brands/adapters/NOTICE.md) · [图标许可](ui/public/brands/adapters/LICENSE) · [Dot 来源](ui/public/brands/adapters/openai-dot.NOTICE.md) · [应用清单](ui/public/brands/apps/manifest.json) · [应用图标许可](ui/public/brands/apps/LOBE-LICENSE) |
| Hermes 适配器 | [Nous Research 许可](packages/adapters/hermes/LICENSE) |
| ClipLab | [来源与修改](packages/shared/src/cliplab/PROVENANCE.md) · [许可](packages/shared/src/cliplab/LICENSE) |
| 可选电话助手 | [组件许可](packages/teams-catalog/catalog/optional/communications/speko-company-phone-agent/LICENSE) |
| 反馈技能 | [complain](skills/complain/LICENSE) · [suggestion-box](skills/suggestion-box/LICENSE) |
| 无障碍测试夹具 | [原始许可](tests/runner-e2e/fixtures/accessibility-source/LICENSE.md) |
| OpenTelemetry 数据结构 | [来源与改编说明](tests/runner-e2e/OTLP-NOTICE.md) · [Apache 2.0](tests/runner-e2e/OTLP-LICENSE.txt) |
| 容器构建中的 Tailscale | [许可文本](docker/tailscale.LICENSE) |

## 独立获取的依赖

依赖版本请查阅包清单、锁文件及构建脚本。浏览器推理库、模型权重、外部服务和可选命令行工具由使用者按需获取，各自适用其发布者的许可与使用条款。本仓库的 MIT 许可不替代这些条款。
