# ops installer for Windows: downloads the binary, verifies its SHA-256, installs to ~\.local\bin.
$ErrorActionPreference = 'Stop'
$base = if ($env:OPS_BASE) { $env:OPS_BASE } else { 'https://ops.vlerp.dev' }
$dest = if ($env:OPS_INSTALL_DIR) { $env:OPS_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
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
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $env:OPS_NO_PATH -and -not (($userPath -split ';') -contains $dest)) {
    [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $dest), 'User')
    Write-Host "ops install: added $dest to your user PATH (open a new terminal)"
  }
  Write-Host ("ops install: installed " + (Join-Path $dest 'ops.exe') + " (" + (& (Join-Path $dest 'ops.exe') version) + ")")
  if (-not $env:OPS_NO_MCP -and (Get-Command claude -ErrorAction SilentlyContinue)) { & (Join-Path $dest 'ops.exe') mcp install }
  else { Write-Host 'ops install: next, give Claude Code the ops tools: ops mcp install' }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
