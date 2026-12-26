# AGENTS.md

Personal macOS dotfiles plus `tm`, a task manager for Claude Code, Codex and Copilot.

## Rules

- This repo is public. Never commit secrets, tokens, private hosts or personal data.
- Files here are symlinked into `$HOME`: an edit is live at once. Treat shell, git and ssh config as production.
- macOS only.
- Do not run `install.sh`, `bootstrap.sh`, `scripts/macos.sh` or `dot update` unless asked: they change the machine.
- Commit or push only when asked.

## Layout

| Path | Holds |
|---|---|
| `.zshrc`, `.zsh/`, `.config/`, `.gitconfig` | linked configs (list: `link_file` calls in `install.sh`) |
| `install.sh`, `scripts/`, `Brewfile*` | setup; `Brewfile.home` and `Brewfile.work` are per profile |
| `bin/tm.ts` | `tm` CLI (Deno) |
| `bin/tm-plugin/tm-core/` | `tm` logic and its tests |
| `bin/tm-plugin/hooks/` | Claude Code mod |
| `bin/tm-plugin/{skills,agents,codex,copilot}/` | skills and agents per tool |

Read `README.md` for the shell setup and `bin/tm-plugin/README.md` for `tm`, only when the work needs them.

## Checks

Run the ones that cover what you changed:

| Changed | Run |
|---|---|
| `bin/` | `deno test --allow-all bin/tm-plugin/tm-core/ bin/tm-rich/` |
| `pj` | `zsh tests/pj.zsh` |
| `scripts/sync.sh` | `bash tests/sync.sh` |
| other shell files | `zsh -n <file>` or `bash -n <file>` |

## tm

- `tm` on PATH is a compiled copy. After changing `bin/tm.ts` or `tm-core`, rebuild with `bash scripts/tm-plugin.sh`.
- A new subprocess in the CLI must be added to `--allow-run` in `scripts/tm-plugin.sh`.
- Every `tm` feature must work with Claude, Codex and Copilot, or say which it does not cover.
- Shared logic goes in `tm-core`; keep the per-tool files thin.
