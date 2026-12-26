# PRTS Zemax adapter (canonical copy)

Copied 2026-12-15 from the machine's existing `C:\prts-workspace\zemax_control` (now `C:\voidia-workspace\zemax_control`; owner's tool, no external package pulled). This directory is the versioned canonical source for the R1/R3 trusted adapter. `MANIFEST.sha256` records the source-file hashes; `C:\voidia-data\zemax-adapter\v1\zemax_control` and the workspace copy are synced from here for this trial.

Local changes vs the original snapshot:

- `cli.py`: pure HTTP client; does not import the `zemax_control` package (avoids pythonnet/.NET diagnostics pipes under a restricted local sandbox).
- `cli.py`: `--json` may be written before or after the subcommand; a start that times out terminates only the daemon process it spawned (no orphan); non-zero exit codes are preserved for business errors.
- `lde.py`: `get_all_surfaces()` uses ZOS 0-based rows; `get_first_order_data()` labels ZOS out parameters with their real names (no more F/# called `focal_length`).
- `zemax-cli.cmd`: missing venv fails closed (exit 127) with an explicit message; no silent PATH-`python` fallback; a non-zero exit with a present venv reports the interpreter/command failure explicitly.
- `daemon.py`/`cli.py`: `--readonly` mode exposes only `/health`, `/first-order` and `/shutdown`; the fixed snapshot/probe are set at start. `/open`, `/run`, `/inspect`, `/save` etc. return 403 in this mode. `cli.py first-order` is the only data call the R1 host bridge makes.

The generic upstream Zemax CLI remains a user tool. PRTS models use only the owner-enabled `zemax_readonly` host bridge, never arbitrary `run`/path/endpoint input.

`MANIFEST.sha256` covers the canonical source files. The trusted install copy (`C:/voidia-data/zemax-adapter/v1/zemax_control`) is byte-identical to this directory for `.py`/`.cmd` files. The fixed structured probe lives in the repo at `scripts/zemax/read_first_order.py` and is installed as `C:/voidia-data/zemax-adapter/v1/read_first_order.py`. R3 owner configuration freezes the CLI and probe SHA256 values (`cliSha256`, `probeSha256`); the host bridge refuses a mismatch at startup.
