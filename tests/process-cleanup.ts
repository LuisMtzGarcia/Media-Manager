import { spawnSync } from "node:child_process";

export interface RecordedProcess {
  pid: number;
  startIdentity: string;
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function runPowerShell(script: string): string {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: 20000, windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`PowerShell cleanup failed: ${result.stderr}`);
  return result.stdout.trim();
}

function parseRecorded(raw: string): RecordedProcess[] {
  if (!raw) return [];
  const parsed = JSON.parse(raw) as RecordedProcess | RecordedProcess[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function shortPath(path: string): string {
  const result = spawnSync("cmd.exe", ["/c", `for %I in ("${path}") do @echo %~sI`], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const value = result.stdout.trim();
  return value || path;
}

export function findProcessesByMarker(marker: string): RecordedProcess[] {
  if (process.platform !== "win32") return [];
  const shortMarker = shortPath(marker);
  const script = `$markers=@(${psQuote(marker)},${psQuote(shortMarker)})
try{ $long=(Get-Item -LiteralPath ${psQuote(marker)} -Force -ErrorAction Stop).FullName; if(-not [string]::IsNullOrWhiteSpace($long)){ $markers+=$long } }catch{}
$items=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $line=$_.CommandLine; if($null -eq $line){ return $false }; foreach($m in $markers){ if($line.IndexOf($m,[StringComparison]::OrdinalIgnoreCase) -ge 0){ return $true } }; return $false })
$out=@()
foreach($item in $items){ $out += [pscustomobject]@{ pid=[int]$item.ProcessId; startIdentity=$item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture) } }
ConvertTo-Json -InputObject @($out) -Compress`;
  return parseRecorded(runPowerShell(script));
}

export function getProcessStartIdentity(pid: number): string | null {
  if (process.platform !== "win32") return null;
  const script = `$item=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue
if($null -eq $item){ '' } else { $item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture) }`;
  const raw = runPowerShell(script);
  return raw || null;
}

export function killRecordedProcesses(recorded: RecordedProcess[]): RecordedProcess[] {
  if (process.platform !== "win32" || recorded.length === 0) return [];
  const entries = recorded.map(
    (item) => `[pscustomobject]@{ pid=${item.pid}; startIdentity=${psQuote(item.startIdentity)} }`,
  );
  const script = `$recorded=@(${entries.join(",")})
foreach($entry in $recorded){
  $item=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$entry.pid) -ErrorAction SilentlyContinue
  if($null -eq $item){ continue }
  $actual=$item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)
  if($actual -cne [string]$entry.startIdentity){ continue }
  try{ Stop-Process -Id ([int]$entry.pid) -Force -ErrorAction Stop }catch{}
}
$deadline=(Get-Date).AddSeconds(5)
do{
  $remaining=@()
  foreach($entry in $recorded){
    $item=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$entry.pid) -ErrorAction SilentlyContinue
    if($null -eq $item){ continue }
    $actual=$item.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)
    if($actual -ceq [string]$entry.startIdentity){ $remaining += [pscustomobject]@{ pid=[int]$entry.pid; startIdentity=$actual } }
  }
  if($remaining.Count -eq 0){ break }
  Start-Sleep -Milliseconds 100
}while((Get-Date) -lt $deadline)
ConvertTo-Json -InputObject @($remaining) -Compress`;
  return parseRecorded(runPowerShell(script));
}

export function cleanupProcessesByMarker(
  marker: string,
  recorded: RecordedProcess[] = [],
): RecordedProcess[] {
  if (process.platform !== "win32") return [];
  const all = new Map<number, RecordedProcess>();
  for (const item of recorded) all.set(item.pid, item);
  for (let round = 0; round < 3; round++) {
    for (const item of findProcessesByMarker(marker)) all.set(item.pid, item);
    const survivors = killRecordedProcesses([...all.values()]);
    if (survivors.length === 0) {
      const remaining = findProcessesByMarker(marker);
      if (remaining.length === 0) return [];
      for (const item of remaining) all.set(item.pid, item);
    }
  }
  return findProcessesByMarker(marker);
}

export function registerExitCleanup(cleanup: () => void): () => void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    try {
      cleanup();
    } catch {}
  };
  const onExit = () => run();
  const onSignal = () => {
    run();
    process.exit(130);
  };
  process.once("exit", onExit);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return () => {
    process.removeListener("exit", onExit);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  };
}
