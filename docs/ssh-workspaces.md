# SSH workspaces

Camellia can run a conversation in a Linux directory reached through the
computer's OpenSSH client. The workspace remains part of the desktop
conversation list; it is not a second Camellia installation and does not open a
public listener on the server.

## First release

The first release supports **Codex API mode only**. It uses the desktop's
configured API routes and a private reverse tunnel to the desktop router. A
ChatGPT subscription login, another harness, a Goal verifier, a scheduled task,
or a native fork in an SSH workspace is rejected rather than run locally by
mistake.

Open **Workspaces → Add workspace → SSH workspace**. Enter an alias from
`~/.ssh/config` or a `user@host` address and port, connect once to verify the
host identity and Linux shell, then browse or type an absolute directory. The
first connection uses the existing SSH config, key, agent, and jump-host rules;
Camellia never asks for a password on hidden stdio. A changed host key must be
handled explicitly in the user's SSH configuration.

Install the pinned Codex runtime from the same dialog. It is staged as the
official `@openai/codex` Linux x64 archive and unpacked under
`$HOME/.camellia/codex/runtime/codex`; the remote account needs `node`, `tar`,
and a writable home directory. The desktop key is never copied to the host.
Every conversation uses a private config directory under
`$HOME/.camellia/codex/config`.

Release builds should stage the pinned Linux archive before packaging:

```powershell
npm run prepare:ssh-runtime
```

The archive is optional because the rest of Camellia does not need it. A
desktop installation without the staged archive can prepare it when the user
installs an SSH runtime, using the normal configured download connection.

The workspace's execution target is the Linux directory. Git, shells, tests,
Python, GPUs, and files opened by Codex all refer to that machine. The existing
right-hand preview and local file search remain desktop features; they are not
silently redirected into the remote host. Download or inspect remote files
through the conversation and the remote tool output until remote artifact
transfer and port forwarding are added.

## Disconnecting

Closing the dialog or pausing a turn does not submit a training job or restart
work. A dropped SSH connection ends the remote app-server; the transcript stays
in Camellia and the next verified connection starts a fresh native conversation
from the saved public history. A scheduler-owned job may continue independently,
but Camellia does not retry a command or claim its status while the host is
unreachable.

## Development checks

The deterministic checks do not contact a real server:

```powershell
node --test tests/ssh-workspaces.test.js
python tests/ssh-workspaces-ui.py
```

The browser test uses a fake OpenSSH probe and the real shared workspace IPC.
A real acceptance run should use a disposable Linux x86-64 host, verify the host
key, install the runtime, create a project, run one API-backed Codex turn, edit a
file, execute a read-only command, stop a turn, and reconnect.
