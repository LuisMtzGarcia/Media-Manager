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
The offline alternative requires a populated default pnpm store. If you
want to reuse the separate store from a previous online export, set
`$storeDir` to its absolute path before running the block. For example,
save `$storeDir = Join-Path $scratch 'store'` in the original session before
creating the second export. Keep the store until the second install finishes.

```powershell
$storeOptions = @()
if ($storeDir) {
    $storeOptions = @('--store-dir', (Resolve-Path -LiteralPath $storeDir).Path)
}
pnpm.cmd install --frozen-lockfile --offline --ignore-scripts @storeOptions
if ($LASTEXITCODE) { throw 'Frozen installation failed' }
foreach ($step in 'check','build','lint') {
    pnpm.cmd run $step
    if ($LASTEXITCODE) { throw "Failed $step" }
}
```

After either build, verify the isolation adapter before starting PostgreSQL.
The first command uses inert substitutes for the network, database and queue.
It must pass both tests. The second checks the compiled worker with simulated
queues, including a failed discovery pass and cleanup. Run these in their
own Node processes before starting the disposable database.

```powershell
node.exe --test tests/readiness-runner.test.cjs
if ($LASTEXITCODE) { throw 'Isolation check failed. Do not start the database tests.' }
node.exe --test tests/readiness-worker.test.cjs
if ($LASTEXITCODE) { throw 'Worker recovery failed' }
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
The original five tests cover `search.live`, `telegram.persistence.isolated`
and `request.live`. The intake changes add ten tests in
`comic-intake.isolated`. The two isolation checks are separate from these
database counts. To reproduce a single group after the guard checks, run
`./scripts/readiness.ps1 -ToolsRoot $tools -Tests dist/tests/search.live.js`.
For the comic catalog miss and worker-lease cases use
`./scripts/readiness.ps1 -ToolsRoot $tools -Tests dist/tests/comic-intake.isolated.js`.
Always invoke the wrapper. A `READINESS_PG_PORT` environment variable alone
does not redirect the application's connection. The runner must load its
isolation adapter in each test process. Do not run an individual compiled
test directly or start a second server by hand to diagnose a timeout.

The runner removes its temporary directory after PostgreSQL reports stopped
status 3 and the PID file is absent. An uncertain shutdown retains the directory
and fails the run. `-Keep` requests retention of the stopped test database.
Preserve any retained directory until its ownership and shutdown are confirmed.

## Restart with a private queue

Use the fresh export above. Keep the working directory free of installation
configuration, credentials and enrollment records. The bundle must include
Memurai, its CLI, PostgreSQL and PowerShell 7. The current Windows account must
be able to start Memurai in user mode and inspect its own listening ports.

```powershell
node.exe --test tests/readiness-runner.test.cjs tests/readiness-library-guard.test.cjs
if ($LASTEXITCODE) { throw 'Isolation controls failed' }
node.exe ./scripts/readiness-queue.cjs $tools
if ($LASTEXITCODE) { throw 'Queue recovery failed' }
```

The launcher uses a random password and a new profile, verifies an empty
queue and the owning process on an ephemeral loopback port, then runs three
processes against one disposable database. Telegram and provider HTTP are
controlled responses. The first process persists one intake and one reply.
The next starts a real BullMQ consumer, performs one search and saves one
discovery. The last replays the same update and restarts the consumer.
Expect one hourly scheduler, offset 702, one budget charge, and zero requests,
assets and repeated HTTP calls on replay. Require `QUEUE_CLEANUP stopped=true
removed=true`. Never run this child test directly or point it at an existing
queue. This verifies consumer restart with the broker still running.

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

## Disposable library scans

Use the same separate checkout, verified storage, build and bundle. Allow
at least 6 GiB of available RAM and more than 20 GiB free on the enrolled
volume. Run from a Windows PowerShell 7 session. The launcher checks the
volume without enrollment and starts one new private profile at a time.
Keep the installation's credentials and library paths out of the checkout.

```powershell
node.exe --test tests/readiness-library-guard.test.cjs tests/readiness-runner.test.cjs
if ($LASTEXITCODE) { throw 'Isolation checks failed' }
& $pwsh -NoProfile -NonInteractive -File ./scripts/readiness-libraries.ps1 -BundleRoot $bundle
if ($LASTEXITCODE) { throw 'Private library scan failed' }
```

Use `-Library Komga` or `-Library Jellyfin` on the last command for a focused
run. Look for `KOMGA_OBSERVED` with six ready books in four series, 18 pages,
and numeric order 1, 2, 10. Expect `JELLY_OBSERVED` with six distinct files,
two movies, four season-one episodes and the four original IDs unchanged.
Both runs check the actual library APIs and verify that the owned child
stopped and its directory was removed. A path can appear in Jellyfin
before the episode number has been indexed. The test waits for both.

These checks start at publication using generated CBZ files and test clips.
They do not authorize downloads, touch an existing library or test client
playback. If shutdown or volume identity cannot be verified, leave the
directory in place. Never stop another process to free a port.

## Public metadata checks

These checks are optional network operations after a clean build. Use a fresh
PowerShell session with the bundled Node on PATH and no application secrets.
Check current provider terms, limits and outstanding cooldowns before a run.
Coordinate with the intake owner before using any title from a live case.
The controls below use public search terms only. They do not require an
account, a running manager or a download client.

Check the access policy once. A denial, challenge or redirect is a reason
to stop for that host. Do not use a solver, alternate host or alternate
credentials to get around a denial. Never print or save a response body
containing provider results, download links or request credentials.

```powershell
foreach ($hostName in '1337x.to','nyaa.si','getcomics.org') {
    $response = Invoke-WebRequest "https://$hostName/robots.txt" -UserAgent 'MediaManagerReadiness/1.0' -TimeoutSec 15 -MaximumRedirection 0 -SkipHttpErrorCheck
    "$hostName $($response.StatusCode)"
    if ($response.StatusCode -eq 200 -and $response.Headers['Content-Type'] -match 'text/plain') {
        ($response.Content -split "`n") | Where-Object { $_ -match '^(User-agent|Disallow|Allow|Crawl-delay):' }
    }
}
```

At the first check 1337x was blocked. The following block is only for the
two permitted RSS endpoints. Skip a provider if the access check changes.
Respect any longer wait the provider asks for, and never run this alongside
another live probe. The program prints counts only. Use the clean export
directory as the working directory.

```powershell
@'
const {searchUrl} = require("./dist/packages/core/discovery");
const {rss} = require("./dist/packages/core/listings");
const controls = [
  ["nyaa","Sintel","1_2"],
  ["nyaa","Big Buck Bunny","1_2"],
  ["nyaa","Pepper & Carrot","3_1"],
  ["getcomics","Little Nemo","1_2"]
];
(async () => {
  const held = new Set();
  for (const [site, query, category] of controls) {
    if (held.has(site)) continue;
    await new Promise(resolve => setTimeout(resolve,6500));
    const url = new URL(searchUrl(site,query,category));
    const origin = site === "nyaa" ? "https://nyaa.si" : "https://getcomics.org";
    if (url.origin !== origin || url.pathname !== "/" || url.username || url.password)
      throw Error("UNEXPECTED_ROUTE");
    try {
      const res = await fetch(url, { redirect:"manual", credentials:"omit",
        headers:{"User-Agent":"MediaManagerReadiness/1.0", Accept:"application/rss+xml, application/xml;q=0.9, text/xml;q=0.8"},
        signal:AbortSignal.timeout(18000) });
      if (!res.ok || res.headers.has("retry-after")) {
        await res.body?.cancel();
        console.log(site,query,res.status,"held");
        held.add(site);
        continue;
      }
      const parts = [];
      let bytes = 0;
      for await (const part of res.body) {
        if ((bytes += part.length) > 4194304) throw Error("OVERSIZE");
        parts.push(part);
      }
      const rows = rss(site,Buffer.concat(parts).toString("utf8"),category);
      const count = rows.filter(row => row.name.toLowerCase().includes(query.toLowerCase())).length;
      console.log(site,query,res.status,rows.length,count);
    } catch {
      console.log(site,query,"held after network or parser failure");
      held.add(site);
    }
  }
  if (held.size) process.exitCode = 1;
})().catch(() => { console.log("Probe stopped"); process.exitCode = 1; });
'@ | node.exe -
if ($LASTEXITCODE) { throw 'At least one provider check is incomplete' }
```

Read the two counts as parsed rows and title substring matches. A zero
count confirms an empty response only. Never treat a listed title as an
approved source.
