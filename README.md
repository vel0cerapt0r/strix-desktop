# Strix Desktop (`strix gui`)

Local web UI for [Strix](https://github.com/usestrix/strix) 1.8.1 that works without a terminal.
This repository holds the patch for the desktop mode, based on `usestrix/strix` tag `v1.8.1`.

It is not an official Strix release.

## What it adds

- `strix gui [--host HOST] [--port PORT] [--no-open]` starts a local server and opens the browser.
- Start screen: target list (add / remove), instruction, model. No terminal interface is needed.
- The model is saved to `~/.strix/cli-config.json` as `STRIX_LLM`. The saved API key and base URL stay as they are.
- With no target, the start screen asks to mount the working folder as a workspace.
- After start, the same server serves the live scan: transcript, agents, findings, approvals, steering.
- When a scan is finished, **New scan** in the sidebar starts the next one.
- Run history is open for the local desktop session without email verification.

## HTTP API (desktop mode)

All `POST /api/setup/*` calls need the session cookie that the tokened URL sets.

| Method | Path | Body | Action |
| --- | --- | --- | --- |
| GET | `/api/capabilities` | | `{"can_steer": bool, "can_setup": bool}` |
| GET | `/api/setup` | | Start screen state |
| POST | `/api/setup/target` | `{"target": "..."}` | Add a target |
| POST | `/api/setup/remove-target` | `{"target": "..."}` | Remove a target |
| POST | `/api/setup/instruction` | `{"instruction": "..."}` | Set the instruction |
| POST | `/api/setup/model` | `{"model": "provider/model"}` | Set and save the model |
| POST | `/api/setup/start` | `{"mount_working_dir": false}` | Start the scan |
| POST | `/api/setup/confirm-mount` | `{"approved": true}` | Answer the workspace mount prompt |
| POST | `/api/setup/new` | `{}` | Back to the start screen after a finished scan |

## Apply the patch

Decode the patch, then apply it to a clean Strix 1.8.1 source checkout:

```bash
cat strix-desktop.patch.xz.b64.part-* | base64 -d | xz -d > strix-desktop.patch
cd strix-1.8.1
git apply --check /path/to/strix-desktop.patch
git apply /path/to/strix-desktop.patch
(cd strix/interface/viewer/frontend && npm ci && npm run build)
```

Run from source with `uv sync` and `uv run strix gui`, or build the Windows exe with PyInstaller as upstream does.
Strix still needs Docker Desktop with the WSL2 backend and a model key (`STRIX_LLM`, `LLM_API_KEY`).

## Files changed by the patch

- `strix/interface/gui/` (new): `cli.py`, `runtime.py`, `__init__.py`
- `strix/interface/main.py`, `strix/interface/cli_args.py`: `strix gui` command
- `strix/interface/tui/backend/controller.py`: `setup.remove_target`, `setup.set_model`, `reset_setup`, shared viewer handlers
- `strix/interface/tui/runtime.py`: model re-check after a model change
- `strix/interface/viewer/server.py`: desktop mode, `/api/setup*` endpoints, history unlock
- `strix/interface/viewer/frontend/src/App.tsx`, `components/Sidebar.tsx`, `components/NewScanView.tsx` (new), `data/serverSource.ts`
- `strix/config/loader.py`, `strix/config/__init__.py`: `persist_setting` (save only `STRIX_LLM`)
- `tests/test_gui_desktop.py` (new): tests for the setup commands and the desktop server

## Checks done

- Python tests: `pytest` on the new and related viewer / controller / runtime / config / main tests (206 passed).
- `ruff check` and `ruff format --check` on the changed files.
- Frontend: `npm run build` and `tsc --noEmit`.
- Not done: a live scan on Windows with Docker Desktop. This was not run.

## License

Apache-2.0, same as Strix. See `LICENSE`.
