# OpenKaban for OpenCode Rune

This is the Rune window half of OpenKaban. It renders the board and calls the
OpenKaban server plugin over RPC (`openkaban.board`). The server plugin must be
registered in `opencode.json(c)` as well; the installer does both.

Install into:

```text
%APPDATA%\rune-opencode\plugins\openkaban
```

Then enable **OpenKaban** in Rune's extension/plugin prompt. The **OpenKaban** row under **New session** opens and focuses the board panel; it does not toggle it off. The titlebar pill and **OpenKaban: open board** do the same.

Rune's plugin API has no top-level page/route contribution, so the board lives in the session side region. Use the panel's close button to hide it.

This folder is copied automatically by `install.ps1`, `install.sh`, and
`scripts/install.mjs --rune`.
