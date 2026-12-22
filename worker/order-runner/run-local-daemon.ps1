param([Parameter(Mandatory=$true)][string]$Node, [Parameter(Mandatory=$true)][string]$EnvFile)
$ErrorActionPreference = 'Stop'
$daemon = Join-Path $PSScriptRoot 'local-daemon.mjs'
$stopFile = Join-Path (Split-Path -Parent $EnvFile) 'local-daemon-stop'
while (!(Test-Path -LiteralPath $stopFile)) {
  $child = Start-Process -FilePath $Node -ArgumentList @("`"$daemon`"", "`"$EnvFile`"") -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -Wait -PassThru
  if (Test-Path -LiteralPath $stopFile) { break }
  # 78 = 비밀값 보관소 손상·다른 계정·값 누락. 재시작해도 같으므로 반복하지 않는다(로그 SECRET_VAULT_FAILED 확인 후 재설치).
  if ($child.ExitCode -eq 78) { break }
  Start-Sleep -Seconds 10
}
