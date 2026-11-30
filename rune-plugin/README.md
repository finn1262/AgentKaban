# OpenKaban for OpenCode Rune

This is the Rune window half of OpenKaban. It renders the board and calls the
OpenKaban server plugin over RPC (`openkaban.board`). The server plugin must be
registered in `opencode.json(c)` as well; the installer does both.

The board opens on **All projects**, merges tasks across the enabled boards
found in the app's sessions, and remembers its selected project scope. Cards in
All-projects mode carry the project name, and task moves keep the card's own
project. Columns run **Needs Review, Inbox, Ready, In Progress, Blocked, Done,
Cancelled**. Drag-and-drop only accepts the desktop board's legal user
transitions, so dropping into Needs Review or In Progress (or an illegal jump
such as Done to Inbox) shows a notice instead of calling the server. Changing
scope loads the selected board immediately; **All projects** refreshes every
known board. The Rune task dialog is still title-only; use the desktop GUI for
the rich composer and file attachments.

Install into:

```text
%APPDATA%\rune-opencode\plugins\openkaban
```

Then enable **OpenKaban** in Rune's extension/plugin prompt. The **OpenKaban** row under **New session** opens and focuses the board panel; it does not toggle it off. The titlebar pill and **OpenKaban: open board** do the same.

Rune's plugin API has no top-level page/route contribution, so the board lives in the session side region. Use the panel's close button to hide it.

This folder is copied automatically by `install.ps1`, `install.sh`, and
`scripts/install.mjs --rune`.
