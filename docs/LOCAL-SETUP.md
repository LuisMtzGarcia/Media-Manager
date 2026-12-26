# Local isolated setup

## Start from the committed snapshot

Use Windows x64 with PowerShell 7, Git, tar.exe, curl.exe and Windows Installer.
Python is needed for the coordination board. The offline supervisor tests need
the actual PowerShell distribution at `.tools/pwsh/pwsh.exe` in the bundle.
The check used PowerShell 7.7.1. qBittorrent is a separate prerequisite for
real torrent transfers. None of the following commands starts a live manager.

Open a fresh PowerShell session in this repository. Export the intended
commit to a new directory, so unrelated work and private deployment state
cannot enter the test. Record the SHA that Git prints.

```powershell
$ErrorActionPreference = 'Stop'
$revision = git rev-parse --verify HEAD
if ($LASTEXITCODE) { throw 'No commit selected' }
$revision
$scratch = Join-Path $env:TEMP ("manager-check-" + [guid]::NewGuid().ToString('N'))
$checkout = (New-Item -ItemType Directory -Path "$scratch/source").FullName
git archive --format=zip -o "$scratch/snapshot.zip" $revision
if ($LASTEXITCODE) { throw 'Snapshot failed' }
tar.exe -xf "$scratch/snapshot.zip" -C $checkout
if ($LASTEXITCODE) { throw 'Extraction failed' }
Set-Location -LiteralPath $checkout
```

Use a separate, trusted bundle root containing the repository's `scripts`
and `.tools`. Change the example path to that directory. Do not copy the
running installation's configuration, databases, credentials or volume marker.

```powershell
$bundle = (Resolve-Path "$HOME/Documents/ChatGPT/Media Manager").Path
$tools = Join-Path $bundle '.tools'
$pwsh = Join-Path $tools 'pwsh/pwsh.exe'
$env:Path = "$tools/node-v24.24.0-win-x64;$tools/node_modules/.bin;$tools/pgsql/bin;$env:Path"
if ((node.exe --version) -ne 'v24.24.0') { throw 'Check bundled Node' }
if ((pnpm.cmd --version) -ne '10.34.10') { throw 'Check bundled pnpm' }
& "$tools/pgsql/bin/initdb.exe" --version
if ($LASTEXITCODE) { throw 'Check bundled PostgreSQL' }
```

For a new dependency store with public registry access, run the following
once. The frozen install must leave the lockfile unchanged. If working
offline, use the populated-store alternative in the next section instead.

```powershell
$before = (Get-FileHash -LiteralPath pnpm-lock.yaml).Hash
pnpm.cmd install --frozen-lockfile --ignore-scripts --store-dir "$scratch/store" --registry https://registry.npmjs.org --fetch-retries 1 --reporter append-only
if ($LASTEXITCODE -or (Get-FileHash -LiteralPath pnpm-lock.yaml).Hash -ne $before) {
    throw 'Frozen installation failed or changed the lockfile'
}
foreach ($step in 'check','build','lint') {
    pnpm.cmd run $step
    if ($LASTEXITCODE) { throw "Failed $step" }
}
```

### Provisioning a bundle

If the tools are missing, start in a separate clean export under PowerShell 7.
Run the following in order. These scripts download and extract tools.
They do not supply PowerShell itself or enroll a storage device.

```powershell
foreach ($name in 'bootstrap','archives','media-tools','services') {
    & pwsh.exe -NoProfile -NonInteractive -File "./scripts/$name.ps1"
    if ($LASTEXITCODE) { throw "Tool setup failed in $name" }
}
```

The bootstrap script requests the pnpm 10 major line. Check the exact version
against the preceding block before use. Supply the complete PowerShell 7
distribution in `.tools/pwsh` for supervisor checks. The second provisioning
trial started with no `.tools` and an empty npm cache. All four scripts passed,
including the checks for downloaded tools. This trial used Windows with
PowerShell 7 already available. First-time disk enrollment remains unverified.

## Disposable request and Telegram checks

Use the isolated checkout and tool paths above. PostgreSQL 17.12 was tested.
Skip the next block if the public-registry install and build already succeeded.
The offline alternative requires an already populated default pnpm store.

```powershell
pnpm.cmd install --frozen-lockfile --offline --ignore-scripts
if ($LASTEXITCODE) { throw 'Frozen installation failed' }
foreach ($step in 'check','build','lint') {
    pnpm.cmd run $step
    if ($LASTEXITCODE) { throw "Failed $step" }
}
```

After either build, verify the isolation adapter before starting PostgreSQL.
The first command uses inert substitutes for the network, database and queue.
It must pass both tests. The runner then starts the database tests.

```powershell
node.exe --test tests/readiness-runner.test.cjs
if ($LASTEXITCODE) { throw 'Isolation check failed. Do not start the database tests.' }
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
Always invoke the wrapper. A `READINESS_PG_PORT` environment variable alone
does not redirect the application's connection. The runner must load its
isolation adapter in each test process. Do not run an individual compiled
test directly or start a second server by hand to diagnose a timeout.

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
The current volume check expects a healthy USB Toshiba disk on D with
an exFAT volume labeled `ExtHDD`, a readable unique ID and disk serial, a
matching enrollment in the original bundle root, and the original marker
under `D:\MediaManager`. Keep the enrollment record private. If verification
fails, stop. Never format the drive, create a substitute marker, or enroll
over an existing media root to run these checks.

```powershell
& $pwsh -NoProfile -NonInteractive -File "$bundle/scripts/volume.ps1"
if ($LASTEXITCODE) { throw 'Expected verified storage' }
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
