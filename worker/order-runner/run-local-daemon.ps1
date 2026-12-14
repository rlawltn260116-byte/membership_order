param([Parameter(Mandatory=$true)][string]$Node, [Parameter(Mandatory=$true)][string]$EnvFile)
$ErrorActionPreference = 'Stop'
$daemon = Join-Path $PSScriptRoot 'local-daemon.mjs'
$stopFile = Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-stop'
while (!(Test-Path -LiteralPath $stopFile)) {
  $child = Start-Process -FilePath $Node -ArgumentList @("`"$daemon`"", "`"$EnvFile`"") -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -Wait -PassThru
  if (Test-Path -LiteralPath $stopFile) { break }
  Start-Sleep -Seconds 10
}
