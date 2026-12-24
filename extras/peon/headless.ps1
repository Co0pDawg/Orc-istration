# Dot-sourced by peon-hook.ps1 and peon-nag.ps1. True when nobody sits at the session that ran this hook (claude -p, the SDK,
# orc dispatch, orc bench). CLAUDE_CODE_ENTRYPOINT alone is not enough: a claude -p started from inside another session
# inherits that session's value (`cli`, `orca`), so the command line of the claude process (CLAUDE_PID) is read as well.
function Test-Headless {
  if ($env:ORC_HEADLESS -eq '1' -or $env:CLAUDE_CODE_ENTRYPOINT -like 'sdk*') { return $true }
  if ($env:CLAUDE_PID -notmatch '^\d+$') { return $false }
  $line = [string](Get-CimInstance Win32_Process -Filter "ProcessId=$env:CLAUDE_PID" -ErrorAction SilentlyContinue).CommandLine
  # Quoted arguments go first, so a prompt that mentions -p is not taken for the flag.
  return ($line -replace '"(?:\\.|[^"\\])*"', '""') -cmatch '\s(-p|--print)(\s|$)'
}
