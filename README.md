<p align="center"><img src="assets/icon-256.png" width="88" height="88" alt="Camellia cat logo"></p>

<h1 align="center">Camellia</h1>

<p align="center">One workbench for coding agents, local and remote.</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

Camellia brings **Claude Code, Codex CLI, DeepSeek Harness, Kimi Code, Antigravity, and Grok Build** into a shared desktop workbench. Use a provider API key or a supported subscription, switch engines within a conversation, and keep settings, usage, and account visibility in one place. A paired mobile client extends the same workflow beyond the desktop.

![Current Camellia home screen with running work, recent conversations, and compact engine choices](docs/images/home.png)

## What makes Camellia useful

- **Shared conversations.** Move between engines in one workspace and conversation. Choose a direct continuation or a Markdown handoff when context needs to cross engines. Native histories remain tied to their engines.
- **Official web surfaces.** Switch between Agent and Web to use DeepSeek, Kimi or Doubao in isolated embedded sessions. Each provider keeps its own sign-in, layout adaptations and separate conversation list with rename, pin, share, multi-select and delete actions; web sessions are desktop-only and do not enter mobile remote control.
- **Agent discussions (beta).** Invite up to four configured agents, assign roles, and choose who replies. Discussion messages, member state, tool activity, and approvals stay together in the desktop or paired Android view.
- **One routing and account view.** Manage API providers, multiple keys, supported subscription sign-ins, same-model failover, usage, balances, and optional engine runtimes in the app.
- **SSH workspaces.** Add a Linux project through your own OpenSSH config and run Codex against its real files and tools, without a second Camellia installation or a public server listener. [SSH workspaces](docs/ssh-workspaces.md).
- **Remote work.** Discover computers on the same Tailnet, approve a mobile device once, and read or control selected desktop conversations over the embedded Tailscale connection. A pairing code remains available as a fallback.
- **Project preview and annotations.** Discover running local projects with conversation-linked results first, open them in a shared browser tab, let the agent act and verify in that same tab, and attach element or region feedback to the conversation. [Project preview browser](docs/design/project-browser.md).
- **Inline media.** Explicit `![alt](path)` Markdown shows images and videos inside the conversation on desktop and paired phones; ordinary file links stay artifacts.
- **Long-running work.** Goals, scheduled checks, queued messages, and next-turn model changes help manage work that outlasts one reply. A [work panel](docs/conversation-work-panel.md) gathers subtasks and artifacts on desktop; mobile uses turn cards and child pages with independent controls.

![Illustrative shared conversation in the current desktop interface](docs/images/shared-conversation.png)

## Get started

Download the latest app from [GitHub Releases](https://github.com/chengwang96/Camellia/releases/latest):

| Platform | Download |
| --- | --- |
| Windows x64 | Installer: `Camellia-Setup-<version>-win-x64.exe`; portable app: `Camellia-<version>-win-x64-portable.exe` |
| macOS Apple Silicon | `Camellia-<version>-macOS-arm64.dmg`; update archive: `Camellia-<version>-macOS-arm64.zip` |
| Android ARM64 | `Camellia-Android-<version>.apk` |
| iOS 15 or newer, iPhone and iPad | Unsigned `Camellia-<version>.ipa`, for sideloading or re-signing |

Install the Windows setup package, or launch the portable executable. Desktop downloads include Node.js and npm. On Windows, also install [Git for Windows](https://gitforwindows.org/) with Git Bash. The macOS app is ad-hoc signed and not notarized, so its first launch needs Gatekeeper approval; local setup is described in [source setup and packaging](docs/development.md).

On desktop, Home lists running work and recent conversations first; choose an engine there to start a new conversation, and install it when prompted. Then configure an API provider under **Settings → Providers & Keys**, or connect a supported subscription in **Settings → Engine Settings**. Camellia downloads only the runtimes you choose. Connection validation sends a short model request and may incur provider usage.

For Android installation and desktop pairing, see the [Android guide](android/README.md) and [remote access guide](docs/remote-access.md). For iOS sideloading, see the [iOS guide](ios/README.md).

### Run from source

Desktop source builds target **Windows x64** and **macOS Apple Silicon**. Use Node.js **22.19+ in the 22.x series or 24+**, Git, and Git for Windows with Bash on Windows:

```sh
git clone https://github.com/chengwang96/Camellia.git
cd Camellia
npm ci
npm start
```

## Documentation

The [documentation index](docs/README.md) links configuration, development, remote access, and design records. The guides outside these two READMEs are in English. Screenshots use local demonstration data and show the current interface; they do not show a live account.
