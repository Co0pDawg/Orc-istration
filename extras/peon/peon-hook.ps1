# The one hook entry for peon-ping (Windows), wired to Notification, PermissionRequest and Stop. Skips headless runs, so scheduled
# jobs and benches stay silent, and a Stop while subagents still run: the session wakes again for each one that reports, and
# only the last Stop means the work is done. A background shell does not count, since a dev server may never end.
. (Join-Path $PSScriptRoot 'headless.ps1')
if (Test-Headless) { exit 0 }
$peon = Join-Path $HOME '.claude\hooks\peon-ping\peon.ps1'
if (-not (Test-Path $peon)) { exit 0 }
$utf8 = New-Object Text.UTF8Encoding $false
$json = (New-Object IO.StreamReader ([Console]::OpenStandardInput()), $utf8).ReadToEnd()
try { $ev = $json | ConvertFrom-Json } catch { exit 0 }
if ($ev.hook_event_name -eq 'Stop' -and @($ev.background_tasks | Where-Object { $_.type -in 'subagent', 'workflow' -and $_.status -eq 'running' }).Count) { exit 0 }
# peon.ps1 reads the hook JSON from stdin itself, which is used up here, so it gets its own process and a fresh copy.
$OutputEncoding = $utf8
$json | & powershell -NoProfile -NonInteractive -File $peon
exit 0
