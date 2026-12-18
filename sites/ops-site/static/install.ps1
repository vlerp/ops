# ops installer for Windows: downloads the binary, verifies its SHA-256, installs to ~\.local\bin.
# $env:OPS_SOURCE=1 installs from source instead: clones github.com/vlerp/ops and runs it with Bun.
$ErrorActionPreference = 'Stop'
$base = if ($env:OPS_BASE) { $env:OPS_BASE } else { 'https://ops.vlerp.dev' }
$dest = if ($env:OPS_INSTALL_DIR) { $env:OPS_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
function Finish-Install([string[]]$cmd) {
  $rest = @(); if ($cmd.Count -gt 1) { $rest = $cmd[1..($cmd.Count - 1)] }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $env:OPS_NO_PATH -and -not (($userPath -split ';') -contains $dest)) {
    [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $dest), 'User')
    Write-Host "ops install: added $dest to your user PATH (open a new terminal)"
  }
  if (-not $env:OPS_NO_MCP -and (Get-Command claude -ErrorAction SilentlyContinue)) { & $cmd[0] @rest mcp install }
  else { Write-Host 'ops install: next, give Claude Code the ops tools: ops mcp install' }
}

# $env:OPS_SOURCE=1: install from source instead (a git checkout run by Bun), to read or change how ops works.
if ($env:OPS_SOURCE) {
  $src = if ($env:OPS_SRC) { $env:OPS_SRC } else { Join-Path $HOME '.ops\src' }
  $repo = if ($env:OPS_REPO) { $env:OPS_REPO } else { 'https://github.com/vlerp/ops.git' }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'ops install: git is needed for a source install' }
  $bun = Get-Command bun -ErrorAction SilentlyContinue
  if (-not $bun) { throw 'ops install: Bun is needed for a source install (https://bun.sh), or unset OPS_SOURCE for the binary' }
  if (Test-Path (Join-Path $src '.git')) {
    Write-Host "ops install: updating $src"
    git -C $src pull -q --ff-only; if ($LASTEXITCODE) { throw "ops install: git pull failed in $src" }
  } else {
    Write-Host "ops install: cloning $repo into $src"
    New-Item -ItemType Directory -Force (Split-Path $src) | Out-Null
    git clone -q $repo $src; if ($LASTEXITCODE) { throw 'ops install: git clone failed' }
  }
  Push-Location $src; try { bun install --frozen-lockfile | Out-Null; if ($LASTEXITCODE) { throw "ops install: bun install failed in $src" } } finally { Pop-Location }
  New-Item -ItemType Directory -Force $dest | Out-Null
  $exe = Join-Path $dest 'ops.exe'
  if (Test-Path $exe) { Move-Item -Force $exe "$exe.old" }  # ops.exe would win over ops.cmd on the PATH
  $entry = Join-Path $src 'src\ops.ts'
  Set-Content -Encoding ascii (Join-Path $dest 'ops.cmd') "@bun `"$entry`" %*"
  Write-Host ("ops install: installed " + (Join-Path $dest 'ops.cmd') + " -> $src (" + (& $bun.Source $entry version) + "); edit the code there, ops update pulls")
  Finish-Install @($bun.Source, $entry)
} else {
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64') {
  Write-Host 'ops install: only windows-x64 is built; trying it anyway (runs under emulation on ARM)'
}
$file = 'ops-windows-x64.exe'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("ops-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
  Write-Host "ops install: downloading $file"
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -UseBasicParsing "$base/dl/$file" -OutFile (Join-Path $tmp $file)
  $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS").Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
  $want = ($sums -split "`n" | Where-Object { $_ -match "\s+$([regex]::Escape($file))\s*$" } | ForEach-Object { ($_ -split '\s+')[0] }) | Select-Object -First 1
  $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLower()
  if (-not $want -or $want.ToLower() -ne $got) { throw "ops install: checksum mismatch for $file" }
  Write-Host 'ops install: checksum ok'
  New-Item -ItemType Directory -Force $dest | Out-Null
  Move-Item -Force (Join-Path $tmp $file) (Join-Path $dest 'ops.exe')
  Remove-Item -Force (Join-Path $dest 'ops.cmd') -ErrorAction SilentlyContinue  # left by a source install
  Write-Host ("ops install: installed " + (Join-Path $dest 'ops.exe') + " (" + (& (Join-Path $dest 'ops.exe') version) + ")")
  Finish-Install @(Join-Path $dest 'ops.exe')
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
}
