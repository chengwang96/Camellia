<p align="center"><img src="assets/icon-256.png" width="88" height="88" alt="Camellia 猫咪图标"></p>

<h1 align="center">Camellia</h1>

<p align="center">本地与远程编码 Agent 的统一工作台。</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

Camellia 将 **Claude Code、Codex CLI、DeepSeek Harness、Kimi Code、Antigravity 和 Grok Build** 放进同一个桌面工作台。你可以使用供应商 API Key 或受支持的订阅，在一个会话里切换引擎，并集中查看设置、用量和账号状态。配对的手机客户端也能接入这套工作流。

![当前 Camellia 首页，先展示进行中的任务与最近会话，并以紧凑引擎入口开始新会话](docs/images/home.png)

## 核心能力

- **共享会话。** 在同一个工作区和会话中切换引擎，可直接继续，也可导出 Markdown 交接文件；各引擎的原生历史仍由各自管理。
- **官方 Web。** 通过 Agent / Web 开关使用隔离的 DeepSeek、Kimi 或豆包嵌入式会话；每个平台各自保存登录态、布局适配和独立会话列表，并支持重命名、置顶、分享、多选和删除。网页会话仅限桌面端，不进入手机远程控制。
- **Agent 讨论（beta）。** 邀请最多四个已配置的 Agent，指定身份和回答者；桌面端与已配对的 Android 客户端都能查看消息、成员状态、工具过程和审批。
- **统一的路由与账号视图。** 在应用中管理 API 供应商、多把 Key、受支持的订阅登录、同模型故障转移、用量、余额和按需安装的运行时。
- **SSH 工作区。** 通过你已有的 OpenSSH 配置添加 Linux 项目，让 Codex 直接在服务器真实文件与工具环境中运行，无需再安装一套 Camellia，也无需开放公网端口。[SSH 工作区](docs/ssh-workspaces.md)。
- **远程工作。** 自动发现同一 Tailnet 的电脑，授权一次移动设备后即可读取和控制指定桌面会话；二维码与配对码保留为回退方式。
- **项目预览与批注。** 自动发现本机正在运行的项目，优先显示当前会话相关服务；在共享标签页中打开后，让 Agent 在同一页面操作和验证，并将元素或区域批注附加到会话。[项目预览浏览器](docs/design/project-browser.md)。
- **对话内媒体。** 显式 `![说明](路径)` Markdown 会在桌面和配对手机的对话区直接显示图片或视频；普通文件链接仍作为产物卡片。
- **长期任务。** 目标模式、定时检查、消息队列和下一轮模型切换帮助管理跨越多轮回复的工作。桌面[工作面板](docs/conversation-work-panel.md)集中展示子任务与产物；手机使用轮次卡片和子任务页面，支持独立控制。

![当前桌面界面中的共享会话示例](docs/images/shared-conversation.png)

## 开始使用

从 [GitHub Releases](https://github.com/chengwang96/Camellia/releases/latest) 下载最新版本：

| 平台 | 下载文件 |
| --- | --- |
| Windows x64 | 安装版：`Camellia-Setup-<version>-win-x64.exe`；便携版：`Camellia-<version>-win-x64-portable.exe` |
| macOS Apple Silicon | `Camellia-<version>-macOS-arm64.dmg`；更新包：`Camellia-<version>-macOS-arm64.zip` |
| Android ARM64 | `Camellia-Android-<version>.apk` |
| iOS 15 及以上，iPhone 与 iPad | 未签名的 `Camellia-<version>.ipa`，需自行侧载或重签 |

Windows 安装版按向导安装，便携版直接运行。桌面版本已包含 Node.js 和 npm；Windows 还需要安装附带 Git Bash 的 [Git for Windows](https://gitforwindows.org/)。macOS 版本仅做 ad-hoc 签名、未公证，首次打开需要确认 Gatekeeper 提示；本机运行与构建方式参阅[开发指南](docs/development.md)。

在桌面端首页继续进行中的任务或最近会话；选择引擎会开始一段新会话，并按提示安装运行时。之后在 **设置 → 供应商与 Key** 配置 API 供应商，或在 **设置 → 引擎设置** 登录受支持的订阅。Camellia 只下载你选择的运行时。连接验证会发送一条简短的模型请求，可能产生供应商用量。

Android 安装与电脑配对参见 [Android 指南](android/README.md)和[远程访问指南](docs/remote-access.md)；iOS 侧载参见 [iOS 指南](ios/README.md)。

### 从源码运行

桌面源码构建面向 **Windows x64** 和 **Apple Silicon Mac**。需要 Node.js **22.19 及以上的 22.x 版本，或 24 及以上版本**、Git；Windows 还需要附带 Bash 的 Git for Windows：

```sh
git clone https://github.com/chengwang96/Camellia.git
cd Camellia
npm ci
npm start
```

## 文档

[文档索引](docs/README.md)汇总配置、开发、远程访问和设计文档。除这两份 README 外，指南均为英文。截图使用本地演示数据，展示当前界面，不代表真实账号。
