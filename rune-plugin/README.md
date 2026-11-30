# OpenKaban for OpenCode Rune

This is the Rune window half of OpenKaban. It renders the board and calls the
OpenKaban server plugin over RPC (`openkaban.board`). The server plugin must be
registered in `opencode.json(c)` as well; the installer does both.

Install into:

```text
%APPDATA%\rune-opencode\plugins\openkaban
```

Then enable **OpenKaban** in Rune's extension/plugin prompt and open it from the
session side panel, the sidebar section under **New session**, the titlebar pill,
or **OpenKaban: open board** in the command palette.

This folder is copied automatically by `install.ps1`, `install.sh`, and
`scripts/install.mjs --rune`.
