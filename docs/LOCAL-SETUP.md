# Local isolated setup

## Disposable request and Telegram checks

Use a clean Windows x64 checkout in PowerShell 7, with no `.env` or application state.
The tool bundle must contain Node 24.24.0, pnpm 10.34.10 and PostgreSQL 17.12.
Set `$tools` to an existing bundle or use this checkout's `.tools` folder.
Start in the repository root. The offline install requires an already populated pnpm store.

```powershell
$tools = (Resolve-Path "$HOME/Documents/ChatGPT/Media Manager/.tools").Path
$env:Path = "$tools/node-v24.24.0-win-x64;$tools/node_modules/.bin;$tools/pgsql/bin;$env:Path"
pnpm.cmd install --frozen-lockfile --offline --ignore-scripts
if ($LASTEXITCODE) { throw 'Frozen installation failed' }
pnpm.cmd run build
if ($LASTEXITCODE) { throw 'Build failed' }
./scripts/readiness.ps1 -ToolsRoot $tools
```

The wrapper resolves the runner relative to its own script. It uses the supplied
bundle, falling back to the checkout's `.tools` when no path is supplied.
It starts an empty PostgreSQL cluster on an ephemeral loopback port in `%TEMP%`,
verifies the role, port and data directory, then applies migrations twice.
The preload redirects the application's PostgreSQL pool and blocks live fetch
and queue operations. The tests use active test-only IDs in disposable schemas.
Telegram is simulated. These checks do not exercise a real queue or library.

Expect `migrate x2 ok`, a passing result for each selected file and exit code 0.
The initial isolated group has five tests across `search.live`,
`telegram.persistence.isolated` and `request.live`. To reproduce one file, run
`./scripts/readiness.ps1 -ToolsRoot $tools -Tests dist/tests/search.live.js`.
Do not run these files directly against the installation's database.

The runner removes its temporary directory after PostgreSQL reports stopped
status 3 and the PID file is absent. An uncertain shutdown retains the directory
and fails the run. `-Keep` requests retention of the stopped test database.
Preserve any retained directory until its ownership and shutdown are confirmed.

## Offline tests with generated media

Use the same isolated checkout and build from the preceding section. Keep that
checkout separate from the installation that runs the private services. The
fixture runner requires an enrolled ExtHDD with more than 20 GiB free, the
existing verification script and enrollment record, bundled PowerShell 7 and
Node, and a normal NTFS temporary folder for the process and junction tests.
The bundle root is the installation directory that contains both `scripts`
and `.tools`. Keep the enrollment record in its original private location.

```powershell
$bundle = (Resolve-Path "$HOME/Documents/ChatGPT/Media Manager").Path
$pwsh = Join-Path $bundle '.tools/pwsh/pwsh.exe'
& $pwsh -NoProfile -NonInteractive -File ./scripts/readiness-offline.ps1 -BundleRoot $bundle -BooksOnly
if ($LASTEXITCODE) { throw 'Book regressions failed' }
& $pwsh -NoProfile -NonInteractive -File ./scripts/readiness-offline.ps1 -BundleRoot $bundle
if ($LASTEXITCODE) { throw 'Offline regressions failed' }
```

The first invocation is a focused subset. Count the results of the second
invocation only for the complete offline total. Its two TAP summaries cover
the media tests and the remaining offline files. The script checks the
volume without enrollment, creates a unique empty directory in Processing
and verifies the temporary directory from Node. It restores the normal
temporary folder for the other group. It removes only its own empty folder
after checking the volume again. A failed volume check or retained content
requires inspection. Do not point these tests at a live library.

Live provider tests, the separate database runner and library availability
checks are outside this offline count. Never run the wildcard integration
command against a working installation as a substitute for isolation.
