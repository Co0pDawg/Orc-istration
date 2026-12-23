<#
.SYNOPSIS
A PreToolUse hook on Bash|PowerShell that enforces the rulebook's hard git rules.

.DESCRIPTION
Deny: git commit on a protected branch, git push to a protected branch, git stash (other than list/show) in a linked
worktree, and git commit, push, merge, rebase, reset, clean, stash, rm, mv, checkout, switch, restore, pull,
cherry-pick, revert and am from read-only roles (scout, researcher, refuter, review-*), directly, through a shell
wrapper (its words judged again as commands, up to MaxWrapperDepth deep; PowerShell encoded-command startup flags
denied outright), or by defining git aliases or includes (-c/--config-env, git config, or
GIT_CONFIG_PARAMETERS/GIT_CONFIG_KEY_<n>). Ask: force-push and git add -A|--all|. .
Protected branches: main, develop, master, or ORC_PROTECTED_BRANCHES (comma list).

It reads the command text only, so it is a seat belt, not a sandbox. Any failure exits 0 with one stderr line: a
broken guard never blocks a session. guard.mjs is the Node port; both take the hook JSON on stdin. Targets Windows
PowerShell 5.1 and PowerShell 7.

.EXAMPLE
'{"tool_name":"Bash","cwd":"C:/repo","tool_input":{"command":"git commit -m x"}}' | powershell -File guard.ps1
#>
# No Pester suite: the repo has none; tests/guard.test.mjs runs this script through the shared node:test payload table.
[CmdletBinding()]
param()
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$script:Warned = $false
function Write-GuardWarning {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    if ($script:Warned) { return }
    $script:Warned = $true
    [Console]::Error.WriteLine("guard: $Message")
}

function Get-GuardProperty {
    [CmdletBinding()]
    param($Object, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $Object) { return $null }
    $p = $Object.PSObject.Properties[$Name]
    if ($p) { return $p.Value }
    return $null
}

# Splits a command line into segments of words on && || ; | & ( ) and newlines outside quotes. In Bash the result also
# holds '(' and ')' markers, so a subshell's cd does not leak out of it.
# Both: a # that starts a word outside quotes is a comment to the end of the line; an escape before a newline outside
# quotes joins the lines. Bash: backslash escapes outside quotes and some characters inside double quotes
# (backslash-newline joins there too); heredoc bodies are skipped; $( inside double quotes is read unquoted up to its
# ); $(( )) is one word; a backtick substitution, quoted or not, is read like $( ). PowerShell: backtick escapes;
# backslash is literal (Windows paths); here-strings (@' '@, @" "@) are one word; <# #> is a comment; an unquoted { or
# } ends the command before it, so the first command inside try {, ForEach-Object {, if (...) {, & { or }else{ is
# judged on its own, while ${name} and @{ } stay words.
# Read-only path: Spans gets each segment's word ends and end offset, and with ReadOnly Bash $'...' is read as quotes and
# an unquoted > or < (with any fd digits or & before it) ends the word before it.
function Split-GuardCommand {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
        [bool]$PowerShell,
        [System.Collections.ArrayList]$Spans = $null,
        [bool]$ReadOnly = $false
    )
    $segments = New-Object -TypeName System.Collections.ArrayList
    $words = New-Object -TypeName System.Collections.ArrayList
    $wordEnds = New-Object -TypeName 'System.Collections.Generic.List[int]'
    $outerSpans = New-Object -TypeName System.Collections.ArrayList
    $word = New-Object -TypeName System.Text.StringBuilder
    $heredocs = New-Object -TypeName System.Collections.ArrayList
    # One entry per open $( inside double quotes: its count of nested open parentheses.
    $subst = New-Object -TypeName 'System.Collections.Generic.List[int]'
    # An open Bash backtick substitution: $null, or whether it opened inside double quotes.
    $backtick = $null
    # PowerShell: open ${ and @{ braces, whose } belongs to the word.
    $braces = 0
    $inWord = $false
    $quote = ''
    $esc = if ($PowerShell) { '`' } else { '\' }
    # Characters that need a decision in each state; runs of other characters are copied in one step.
    $plainStop = [char[]]@(' ', "`t", "`n", "`r", "'", '"', '&', '|', ';', '(', ')', '<', '>', '#', '@', '$', '`', '{', '}', $esc)
    $doubleStop = [char[]]@('"', '$', '`', $esc)
    $n = $Text.Length
    $i = 0
    while ($i -lt $n) {
        $c = [string]$Text[$i]
        if ($quote -eq "'" -and $c -ne "'") {
            $k = $Text.IndexOf("'", $i)
            if ($k -lt 0) { $k = $n }
            [void]$word.Append($Text, $i, $k - $i); $i = $k
            continue
        }
        if ($quote -eq '"' -and $doubleStop -notcontains $Text[$i]) {
            $k = $Text.IndexOfAny($doubleStop, $i)
            if ($k -lt 0) { $k = $n }
            [void]$word.Append($Text, $i, $k - $i); $i = $k
            continue
        }
        if (-not $quote -and $plainStop -notcontains $Text[$i]) {
            $k = $Text.IndexOfAny($plainStop, $i)
            if ($k -lt 0) { $k = $n }
            [void]$word.Append($Text, $i, $k - $i); $i = $k; $inWord = $true
            continue
        }
        $next = if ($i + 1 -lt $n) { [string]$Text[$i + 1] } else { '' }
        $prev = if ($i -gt 0) { [string]$Text[$i - 1] } else { '' }
        if (-not $quote -and $PowerShell -and $c -eq '@' -and ($next -eq "'" -or $next -eq '"') -and
            $Text.Substring($i + 2, [Math]::Min(62, $n - $i - 2)) -match '^[ \t]*\r?\n') {
            $close = $Text.IndexOf("`n$next@", $i + 2)
            $i = if ($close -lt 0) { $n } else { $close + 3 }
            $inWord = $true
            continue
        }
        if (-not $quote -and -not $inWord -and $PowerShell -and $c -eq '<' -and $next -eq '#') {
            $close = $Text.IndexOf('#>', $i + 2)
            $i = if ($close -lt 0) { $n } else { $close + 2 }
            continue
        }
        if (-not $quote -and -not $inWord -and $c -eq '#') {
            # A comment runs to the newline, which is still read (it ends the segment and starts any heredoc body).
            $e = $Text.IndexOf("`n", $i)
            $i = if ($e -lt 0) { $n } else { $e }
            continue
        }
        if ($quote -ne "'" -and -not $PowerShell -and $c -eq '$' -and $next -eq '(' -and $i + 2 -lt $n -and [string]$Text[$i + 2] -eq '(') {
            # Arithmetic $(( )): one word, so a << inside it is a shift, not a heredoc.
            $depth = 0
            $k = $i + 1
            for (; $k -lt $n; $k++) {
                $ch = [string]$Text[$k]
                if ($ch -eq '(') { $depth++ }
                elseif ($ch -eq ')') { $depth--; if ($depth -eq 0) { break } }
            }
            $end = [Math]::Min($k, $n - 1)
            [void]$word.Append($Text, $i, $end - $i + 1); $inWord = $true
            $i = $k + 1
            continue
        }
        if ($quote -eq '"' -and -not $PowerShell -and $c -eq '$' -and $next -eq '(') {
            # Command substitution inside double quotes: read it unquoted until its matching ).
            $subst.Add(0)
            $quote = ''
            if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
            [void]$word.Clear(); $inWord = $false
            if ($words.Count) {
                [void]$segments.Add([string[]]$words.ToArray())
                if ($null -ne $Spans) {
                    $sp = @{ Ends = $wordEnds.ToArray(); End = $i }
                    [void]$Spans.Add($sp)
                    [void]$outerSpans.Add($sp)
                }
            }
            $words.Clear(); $wordEnds.Clear()
            [void]$segments.Add('(')
            if ($null -ne $Spans) { [void]$Spans.Add($null) }
            $i += 2
            continue
        }
        if (-not $quote -and -not $PowerShell -and $c -eq '<' -and $next -eq '<') {
            if ($i + 2 -lt $n -and [string]$Text[$i + 2] -eq '<') {
                [void]$word.Append('<<<'); $inWord = $true; $i += 3
                continue
            }
            # A heredoc: read its delimiter (quoted or not); the body is skipped at the next newline.
            if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
            [void]$word.Clear(); $inWord = $false
            $j = $i + 2
            $strip = $j -lt $n -and [string]$Text[$j] -eq '-'
            if ($strip) { $j++ }
            while ($j -lt $n -and ([string]$Text[$j] -eq ' ' -or [string]$Text[$j] -eq "`t")) { $j++ }
            $delim = New-Object -TypeName System.Text.StringBuilder
            while ($j -lt $n -and -not " `t`n`r;&|()<>".Contains([string]$Text[$j])) {
                $q = [string]$Text[$j]
                if ($q -eq "'" -or $q -eq '"') {
                    $end = $Text.IndexOf($q, $j + 1)
                    if ($end -lt 0) { $end = $n }
                    [void]$delim.Append($Text.Substring($j + 1, $end - $j - 1))
                    $j = $end + 1
                } elseif ($q -eq '\') {
                    if ($j + 1 -lt $n) { [void]$delim.Append([string]$Text[$j + 1]) }
                    $j += 2
                } else {
                    [void]$delim.Append($q); $j++
                }
            }
            if ($delim.Length) { [void]$heredocs.Add(@{ Delim = $delim.ToString(); Strip = $strip }) }
            $i = $j
            continue
        }
        # Length of a newline right after an escape (0 when there is none).
        $nl = 0
        if ($c -eq $esc -and $next -eq "`n") { $nl = 1 }
        elseif ($c -eq $esc -and $next -eq "`r" -and $i + 2 -lt $n -and [string]$Text[$i + 2] -eq "`n") { $nl = 2 }
        if ($quote -eq "'") {
            if ($c -eq "'" -and $PowerShell -and $next -eq "'") { [void]$word.Append("'"); $i++ }
            elseif ($c -eq "'") { $quote = '' }
            else { [void]$word.Append($c) }
        } elseif ($quote -eq '"') {
            if ($nl -and -not $PowerShell) { $i += $nl }
            elseif ($c -eq $esc -and $next -ne '' -and ($PowerShell -or "`"\`$``".Contains($next) -or $next -eq "`n")) { [void]$word.Append($next); $i++ }
            elseif ($c -eq '`' -and -not $PowerShell -and $null -eq $backtick) {
                # Backtick substitution inside double quotes: read it unquoted until the closing backtick.
                $backtick = @{ Quoted = $true }
                $quote = ''
                if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
                [void]$word.Clear(); $inWord = $false
                if ($words.Count) {
                    [void]$segments.Add([string[]]$words.ToArray())
                    if ($null -ne $Spans) {
                        $sp = @{ Ends = $wordEnds.ToArray(); End = $i }
                        [void]$Spans.Add($sp)
                        [void]$outerSpans.Add($sp)
                    }
                }
                $words.Clear(); $wordEnds.Clear()
                [void]$segments.Add('(')
                if ($null -ne $Spans) { [void]$Spans.Add($null) }
            }
            elseif ($c -eq '"') { $quote = '' }
            else { [void]$word.Append($c) }
        } elseif ($nl) {
            # A line continuation.
            $i += $nl
        } elseif ($c -eq $esc -and $next -ne '') {
            [void]$word.Append($next); $i++; $inWord = $true
        } elseif ($c -eq "'" -or $c -eq '"') {
            $quote = $c; $inWord = $true
        } elseif ($ReadOnly -and -not $PowerShell -and $c -eq '$' -and $next -eq "'") {
            $inWord = $true
        } elseif ($ReadOnly -and -not $braces -and $inWord -and ($c -eq '>' -or $c -eq '<' -or ($c -eq '&' -and $next -eq '>')) -and
            $word.ToString() -notmatch '^[0-9&*]*[<>]*$') {
            # Read-only path: a redirection operator ends the word it is glued to; trailing fd digits stay with it.
            $w = $word.ToString()
            $fd = [regex]::Match($w, '[0-9]*$').Value
            [void]$words.Add($w.Substring(0, $w.Length - $fd.Length)); if ($null -ne $Spans) { $wordEnds.Add($i) }
            [void]$word.Clear(); [void]$word.Append($fd).Append($c); $inWord = $true
        } elseif ($c -eq '&' -and ($prev -eq '>' -or $prev -eq '<' -or $next -eq '>')) {
            # A redirection (2>&1, &>file), not a separator.
            [void]$word.Append($c); $inWord = $true
        } elseif ($PowerShell -and $c -eq '{') {
            $w = $word.ToString()
            if ($w.EndsWith('$') -or $w.EndsWith('@')) {
                [void]$word.Append($c); $braces++; $inWord = $true
            } else {
                if ($inWord) { [void]$words.Add($w); if ($null -ne $Spans) { $wordEnds.Add($i) } }
                [void]$word.Clear(); $inWord = $false
                if ($null -ne $Spans -and $outerSpans.Count -and -not $subst.Count -and $null -eq $backtick) {
                    foreach ($sp in $outerSpans) { $sp.End = $i }
                    $outerSpans.Clear()
                }
                if ($words.Count) {
                    [void]$segments.Add([string[]]$words.ToArray())
                    if ($null -ne $Spans) { [void]$Spans.Add(@{ Ends = $wordEnds.ToArray(); End = $i }) }
                }
                $words.Clear(); $wordEnds.Clear()
            }
        } elseif ($PowerShell -and $c -eq '}') {
            if ($braces -gt 0) {
                [void]$word.Append($c); $braces--; $inWord = $true
            } else {
                if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
                [void]$word.Clear(); $inWord = $false
                if ($null -ne $Spans -and $outerSpans.Count -and -not $subst.Count -and $null -eq $backtick) {
                    foreach ($sp in $outerSpans) { $sp.End = $i }
                    $outerSpans.Clear()
                }
                if ($words.Count) {
                    [void]$segments.Add([string[]]$words.ToArray())
                    if ($null -ne $Spans) { [void]$Spans.Add(@{ Ends = $wordEnds.ToArray(); End = $i }) }
                }
                $words.Clear(); $wordEnds.Clear()
            }
        } elseif ($c -eq '`' -and -not $PowerShell) {
            # A Bash backtick substitution opens or closes like $( and ).
            if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
            [void]$word.Clear(); $inWord = $false
            if ($null -ne $Spans -and $outerSpans.Count -and -not $subst.Count -and $null -eq $backtick) {
                foreach ($sp in $outerSpans) { $sp.End = $i }
                $outerSpans.Clear()
            }
            if ($words.Count) {
                [void]$segments.Add([string[]]$words.ToArray())
                if ($null -ne $Spans) { [void]$Spans.Add(@{ Ends = $wordEnds.ToArray(); End = $i }) }
            }
            $words.Clear(); $wordEnds.Clear()
            if ($backtick) {
                [void]$segments.Add(')')
                if ($null -ne $Spans) { [void]$Spans.Add($null) }
                if ($backtick.Quoted) { $quote = '"'; $inWord = $true }
                $backtick = $null
            } else {
                [void]$segments.Add('(')
                if ($null -ne $Spans) { [void]$Spans.Add($null) }
                $backtick = @{ Quoted = $false }
            }
        } elseif ('&|;()'.Contains($c) -or $c -eq "`n" -or $c -eq "`r") {
            if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
            [void]$word.Clear(); $inWord = $false
            if ($null -ne $Spans -and $outerSpans.Count -and -not $subst.Count -and $null -eq $backtick) {
                foreach ($sp in $outerSpans) { $sp.End = $i }
                $outerSpans.Clear()
            }
            if ($words.Count) {
                [void]$segments.Add([string[]]$words.ToArray())
                if ($null -ne $Spans) { [void]$Spans.Add(@{ Ends = $wordEnds.ToArray(); End = $i }) }
            }
            $words.Clear(); $wordEnds.Clear()
            if (-not $PowerShell -and $c -eq '(') {
                [void]$segments.Add($c)
                if ($null -ne $Spans) { [void]$Spans.Add($null) }
                if ($subst.Count) { $t = $subst.Count - 1; $subst[$t] = $subst[$t] + 1 }
            }
            if (-not $PowerShell -and $c -eq ')') {
                [void]$segments.Add($c)
                if ($null -ne $Spans) { [void]$Spans.Add($null) }
                if ($subst.Count) {
                    $t = $subst.Count - 1
                    if ($subst[$t] -eq 0) {
                        # Back inside the double-quoted word the substitution sat in.
                        $subst.RemoveAt($t); $quote = '"'; $inWord = $true
                    } else { $subst[$t] = $subst[$t] - 1 }
                }
            }
            if ($c -eq "`n" -and $heredocs.Count) {
                # Skip each pending heredoc body up to its terminator line (leading tabs dropped for <<-).
                $pos = $i + 1
                foreach ($h in $heredocs) {
                    while ($pos -lt $n) {
                        $e = $Text.IndexOf("`n", $pos)
                        $lineEnd = if ($e -lt 0) { $n } else { $e }
                        $line = $Text.Substring($pos, $lineEnd - $pos).TrimEnd([char]13)
                        if ($h.Strip) { $line = $line.TrimStart([char]9) }
                        $pos = if ($e -lt 0) { $n } else { $e + 1 }
                        if ($line -ceq $h.Delim) { break }
                    }
                }
                $heredocs.Clear()
                $i = $pos
                continue
            }
        } elseif ($c -eq ' ' -or $c -eq "`t") {
            if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($i) } }
            [void]$word.Clear(); $inWord = $false
        } else {
            [void]$word.Append($c); $inWord = $true
        }
        $i++
    }
    if ($inWord) { [void]$words.Add($word.ToString()); if ($null -ne $Spans) { $wordEnds.Add($n) } }
    if ($null -ne $Spans -and $outerSpans.Count -and -not $subst.Count -and $null -eq $backtick) {
        foreach ($sp in $outerSpans) { $sp.End = $n }
        $outerSpans.Clear()
    }
    if ($words.Count) {
        [void]$segments.Add([string[]]$words.ToArray())
        if ($null -ne $Spans) { [void]$Spans.Add(@{ Ends = $wordEnds.ToArray(); End = $n }) }
    }
    return , $segments
}

function Get-GuardBasename {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Word)
    $s = $Word.Replace('\', '/')
    $b = $s.Substring($s.LastIndexOf('/') + 1).ToLowerInvariant()
    if ($b.EndsWith('.exe', [System.StringComparison]::Ordinal)) { return $b.Substring(0, $b.Length - 4) }
    return $b
}

# Drops what can stand in front of the command: VAR=value (or VAR+=value), shell keywords, ! { }, and the wrappers
# time, env, command, exec and nohup with their options. On the read-only path (ReadOnly), wrappers are matched by
# basename, -- ends their options, exec -a, time -o/-f and env -S take a value, and Seen collects the assignments
# dropped and each env -S string with the count of words after it.
function Remove-GuardPrefix {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Words,
        [bool]$ReadOnly = $false,
        [hashtable]$Seen = $null
    )
    $prefixWords = 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}'
    $wrappers = 'time', 'env', 'command', 'exec', 'nohup'
    $k = 0
    while ($k -lt $Words.Count) {
        $h = $Words[$k].ToLowerInvariant()
        $wrapper = if ($ReadOnly) { Get-GuardBasename -Word $Words[$k] } else { $h }
        if ($Words[$k] -match '^[A-Za-z_][A-Za-z0-9_]*\+?=') {
            if ($null -ne $Seen) { [void]$Seen.Assigns.Add($Words[$k]) }
            $k++
        } elseif ($prefixWords -contains $h) { $k++ }
        elseif ($wrappers -contains $wrapper) {
            $k++
            while ($k -lt $Words.Count -and $Words[$k].StartsWith('-')) {
                $opt = $Words[$k]
                $take = if ($wrapper -eq 'env' -and ('-u', '--unset', '-C', '--chdir' -ccontains $opt)) { 2 } else { 1 }
                $split = ''
                if ($ReadOnly -and $wrapper -eq 'env') {
                    if ($opt -ceq '-S' -or $opt -ceq '--split-string') {
                        if ($k + 1 -lt $Words.Count) { $split = $Words[$k + 1] }
                        $take = 2
                    } elseif ($opt.StartsWith('--split-string=', [System.StringComparison]::Ordinal)) { $split = $opt.Substring(15) }
                    elseif ($opt -cmatch '^-S.') { $split = $opt.Substring(2) }
                } elseif ($ReadOnly -and (($wrapper -eq 'exec' -and $opt -ceq '-a') -or ($wrapper -eq 'time' -and ('-o', '-f', '--output', '--format' -ccontains $opt)))) {
                    $take = 2
                }
                $k += $take
                if ($split -and $null -ne $Seen) { [void]$Seen.Splits.Add(@{ Text = $split; Rest = [Math]::Max(0, $Words.Count - $k) }) }
                if ($ReadOnly -and $opt -ceq '--') { break }
            }
        } else { break }
    }
    if ($k -ge $Words.Count) { return , ([string[]]@()) }
    return , ([string[]]$Words[$k..($Words.Count - 1)])
}

# PowerShell tool only: drops assignments in front of the command: $r = git ..., $r += ..., $r=git ..., a typed, braced
# or property target ([string]$r, ${r}, $r.x, $r[0]), a comma list ($a, $b = ...) and a chain ($a = $b = ...).
$script:GuardTarget = '(?:\[[^\]]+\])*\$(?:\{[^}]+\}|[A-Za-z0-9_:]+)(?:\.[A-Za-z0-9_]+|\[[^\]]*\])*'
function Remove-GuardAssignment {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Words,
        [bool]$ReadOnly = $false,
        [hashtable]$Seen = $null
    )
    $t = $script:GuardTarget
    $targets = '^' + $t + '(?:,' + $t + ')*$'
    $listed = '^(?:' + $t + ')?(?:,' + $t + ')*,$'
    $glued = '^' + $t + '(?:,' + $t + ')*[-+*/]?=(?!=)(.+)$'
    $w = $Words
    while ($true) {
        $i = 0
        while ($i -lt $w.Count -and $w[$i] -cmatch $listed) { $i++ }
        if ($i + 1 -lt $w.Count -and $w[$i] -cmatch $targets -and $w[$i + 1] -cmatch '^[-+*/]?=$') {
            $w = Remove-GuardPrefix -Words ([string[]]@($w | Select-Object -Skip ($i + 2))) -ReadOnly $ReadOnly -Seen $Seen
            continue
        }
        if ($i -lt $w.Count -and $w[$i] -cmatch $glued) {
            $w = [string[]](@($Matches[1]) + @($w | Select-Object -Skip ($i + 1)))
            continue
        }
        return , ([string[]]$w)
    }
}

# Git Bash writes C: as /c; ~ is the home directory.
function Resolve-GuardDirectory {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Base, [Parameter(Mandatory)][AllowEmptyString()][string]$Dir)
    $d = $Dir
    if ($d -eq '~' -or $d.StartsWith('~/') -or $d.StartsWith('~\')) { $d = $HOME + $d.Substring(1) }
    $onWindows = [System.IO.Path]::DirectorySeparatorChar -eq '\'
    if ($onWindows -and $d -match '^/([a-zA-Z])(/.*)?$') {
        $rest = if ($Matches[2]) { $Matches[2] } else { '/' }
        $d = "$($Matches[1]):$rest"
    }
    try {
        return [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($Base, $d))
    } catch {
        # Windows PowerShell 5.1 refuses targets Node resolves as plain text ($env:X\..., * and ?, < >, too long). Keep
        # the joined text, so the probe finds no directory as guard.mjs does and the later segments are still judged.
        Write-GuardWarning -Message "could not resolve the directory $d ($($_.Exception.Message))"
        return $Base.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar + $d
    }
}

function Invoke-GuardGit {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Cwd, [Parameter(Mandatory)][string[]]$Arguments)
    $psi = New-Object -TypeName System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'git'
    $psi.Arguments = ($Arguments | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEndAsync()
    $err = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(3000)) {
        try { $p.Kill() } catch { Write-GuardWarning -Message "could not stop git: $($_.Exception.Message)" }
        throw "git did not answer in $Cwd"
    }
    $errText = if ($err.Wait(1000)) { $err.Result } else { '' }
    return @{ Code = $p.ExitCode; Out = $out.Result; Err = $errText }
}

function Get-GuardFirstLine {
    [CmdletBinding()]
    param([AllowEmptyString()][string]$Text)
    return @("$Text".Trim() -split '\r?\n')[0]
}

function ConvertTo-GuardPathKey {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Path)
    $s = $Path.Trim().Replace('\', '/').TrimEnd('/')
    if ([System.IO.Path]::DirectorySeparatorChar -eq '\') { $s = $s.ToLowerInvariant() }
    return $s
}

# Current branch ($null when detached; unborn counts as its branch) and whether the directory is a linked worktree.
$script:ProbeCache = @{}
function Get-GuardRepoState {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Cwd)
    if ($script:ProbeCache.ContainsKey($Cwd)) { return $script:ProbeCache[$Cwd] }
    $info = @{ Branch = $null; Linked = $false }
    try {
        if (-not (Test-Path -LiteralPath $Cwd -PathType Container)) { throw "no directory $Cwd" }
        $b = Invoke-GuardGit -Cwd $Cwd -Arguments @('symbolic-ref', '--short', '-q', 'HEAD')
        # Exit 1 is a detached HEAD. Any other failure is git refusing the repo (dubious ownership, a broken .git).
        if ($b.Code -ne 0 -and $b.Code -ne 1) {
            throw "git could not read the branch in $Cwd (exit $($b.Code): $(Get-GuardFirstLine -Text $b.Err)); judged as no branch"
        }
        if ($b.Code -eq 0 -and $b.Out.Trim()) { $info.Branch = $b.Out.Trim() }
        $d = Invoke-GuardGit -Cwd $Cwd -Arguments @('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')
        if ($d.Code -eq 0) {
            $lines = @($d.Out -split '\r?\n')
            if ($lines.Count -ge 2 -and $lines[0] -and $lines[1]) {
                $info.Linked = (ConvertTo-GuardPathKey -Path $lines[0]) -ne (ConvertTo-GuardPathKey -Path $lines[1])
            }
        }
    } catch {
        Write-GuardWarning -Message "$($_.Exception.Message)"
    }
    $script:ProbeCache[$Cwd] = $info
    return $info
}

# Local branch names for push --all; every protected name (so the push is denied) when git cannot list them.
function Get-GuardLocalBranch {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Cwd, [Parameter(Mandatory)][string[]]$Protected)
    $assumed = 'push --all is judged as reaching every protected branch'
    try {
        $r = Invoke-GuardGit -Cwd $Cwd -Arguments @('for-each-ref', '--format=%(refname:short)', 'refs/heads')
        if ($r.Code -eq 0) { return , ([string[]]@($r.Out -split '\r?\n' | Where-Object { $_ })) }
        Write-GuardWarning -Message "git could not list the branches in $Cwd (exit $($r.Code): $(Get-GuardFirstLine -Text $r.Err)); $assumed"
    } catch {
        Write-GuardWarning -Message "$($_.Exception.Message); $assumed"
    }
    return , $Protected
}

function Get-GuardShortFlag {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Arg)
    if ($Arg -cmatch '^-[a-zA-Z]+$') { return $Arg.Substring(1) }
    return ''
}

$script:ReadOnlyDenied = @('commit', 'push', 'merge', 'rebase', 'reset', 'clean', 'stash', 'rm', 'mv', 'checkout', 'switch', 'restore', 'pull', 'cherry-pick', 'revert', 'am')
$script:ShellWrappers = @('sh', 'bash', 'zsh', 'dash', 'ksh', 'busybox', 'pwsh', 'powershell', 'cmd')
$script:GitConfigValueOpts = @('-f', '--file', '--blob', '--type', '--default', '--comment', '--value')
$script:Declarers = @('export', 'declare', 'typeset', 'readonly', 'local')
# How many shell wrappers deep a read-only role's command is judged; a wrapper one deeper is denied.
$script:MaxWrapperDepth = 4

function Test-GuardGitForbiddenConfig {
    [CmdletBinding()]
    param([AllowEmptyString()][string]$Value)
    return ($Value -match '^(alias|include|includeif)\.')
}

# git config: a write (set, --add, --replace-all, or a key and a value) naming an alias. A read is --get*, --list or -l
# before the first positional, a get/list subcommand, or one key alone.
function Test-GuardGitConfigAliasWrite {
    [CmdletBinding()]
    param([AllowNull()][AllowEmptyCollection()][AllowEmptyString()][string[]]$GitArgs)
    if ($null -eq $GitArgs) { return $false }
    $positional = New-Object -TypeName System.Collections.ArrayList
    $read = $false
    $write = $false
    for ($i = 0; $i -lt $GitArgs.Count; $i++) {
        $a = $GitArgs[$i]
        if ($a -ceq '--') {
            for ($k = $i + 1; $k -lt $GitArgs.Count; $k++) { [void]$positional.Add($GitArgs[$k]) }
            break
        }
        if (-not $a.StartsWith('-') -or $a -ceq '-') { [void]$positional.Add($a) }
        elseif ($script:GitConfigValueOpts -ccontains $a) { $i++ }
        elseif ($a -ceq '--add' -or $a -ceq '--replace-all') { $write = $true }
        elseif (-not $positional.Count -and ($a.StartsWith('--get', [System.StringComparison]::Ordinal) -or $a -ceq '--list' -or $a -ceq '-l')) { $read = $true }
    }
    $first = if ($positional.Count) { [string]$positional[0] } else { '' }
    if ('get', 'list', 'get-regexp' -ccontains $first) { $read = $true }
    if ($first -ceq 'set' -or (-not $read -and $positional.Count -ge 2)) { $write = $true }
    if (-not $write) { return $false }
    foreach ($p in $positional) {
        if ($p -match '^alias(\.|$)') { return $true }
    }
    return $false
}

# PowerShell's own startup flags (before the script or command): an encoded command, by any prefix of -EncodedCommand
# or -ec, with -, --, /, // or a Unicode dash. A word after another flag is read as its value.
function Test-GuardPwshEncodedFlag {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Arguments)
    $afterFlag = $false
    foreach ($a in $Arguments) {
        if ($a -notmatch '^[-/\u2013\u2014\u2015][-/\u2013\u2014\u2015]?([a-z]+)(?::.*)?$') {
            if (-not $afterFlag) { return $false }
            $afterFlag = $false
            continue
        }
        $f = $Matches[1].ToLowerInvariant()
        if ($f -ceq 'ec' -or 'encodedcommand'.StartsWith($f, [System.StringComparison]::Ordinal)) { return $true }
        if ('command'.StartsWith($f, [System.StringComparison]::Ordinal) -or 'file'.StartsWith($f, [System.StringComparison]::Ordinal)) { return $false }
        $afterFlag = -not $a.Contains(':')
    }
    return $false
}

function Test-GuardForbiddenGitEnvAssignment {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Word)
    $s = $Word -replace '^\$env:', ''
    if ($s -match '^GIT_CONFIG_PARAMETERS\+?=') { return $true }
    if ($s -match '^GIT_CONFIG_KEY_\d+\+?=(.*)$') {
        return (Test-GuardGitForbiddenConfig -Value $Matches[1])
    }
    return $false
}

# PowerShell: $env:GIT_CONFIG_PARAMETERS or $env:GIT_CONFIG_KEY_<n> set to alias./include./includeIf., glued or spaced.
function Test-GuardPsGitEnv {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Words)
    if (-not $Words.Count) { return $false }
    if (Test-GuardForbiddenGitEnvAssignment -Word $Words[0]) { return $true }
    return ($Words.Count -gt 2 -and
        $Words[0] -match '^\$env:(GIT_CONFIG_PARAMETERS|GIT_CONFIG_KEY_\d+)$' -and
        $Words[1] -cmatch '^[-+*/]?=$' -and
        (Test-GuardForbiddenGitEnvAssignment -Word "$($Words[0])=$($Words[2])"))
}

# The raw command text from word Index of a segment to the segment's end (its words joined when there is no span).
function Get-GuardRawText {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Command,
        $Span,
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Segment,
        [int]$Index
    )
    if ($null -ne $Span -and $Index -gt 0 -and $Index -le $Span.Ends.Count) {
        $start = $Span.Ends[$Index - 1]
        return $Command.Substring($start, [Math]::Max(0, $Span.End - $start))
    }
    if ($Index -ge $Segment.Count) { return '' }
    return ($Segment[$Index..($Segment.Count - 1)] -join ' ')
}

# Read-only roles only: the texts a shell wrapper may run, each with the parser to read it (PowerShell for pwsh and
# powershell): each word after the shell word other than a redirection, and the raw text from each of those words to
# the end of the segment. For cmd, ^ escapes and a leading /c, /k or /r are dropped.
function Get-GuardWrapperCandidate {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Shell,
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Words,
        [Parameter(Mandatory)][AllowEmptyString()][string]$Command,
        $Span,
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Segment,
        [int]$ShellIndex
    )
    $ps = $Shell -eq 'pwsh' -or $Shell -eq 'powershell'
    $out = New-Object -TypeName System.Collections.ArrayList
    for ($j = 1; $j -lt $Words.Count; $j++) {
        # A redirection is no command (a bare operator also takes its target); a <<< here-string is kept.
        if ($Words[$j] -match '^(\d|\*|&)?>>?|^<(?!<)') {
            if ($Matches[0] -ceq $Words[$j]) { $j++ }
            continue
        }
        foreach ($t in @($Words[$j], (Get-GuardRawText -Command $Command -Span $Span -Segment $Segment -Index ($ShellIndex + $j)))) {
            $v = if ($Shell -eq 'cmd') { $t.Replace('^', '').TrimStart() -replace '^//?[ckr]', '' } else { $t }
            if ($v.Trim()) { [void]$out.Add(@{ Text = $v; PowerShell = $ps }) }
        }
    }
    return , $out
}

# A read-only-role verdict for a text a wrapper runs, judged once per text, parser, folder and depth.
function Test-GuardWrapped {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
        [bool]$PowerShell,
        [Parameter(Mandatory)][string]$Cwd,
        [Parameter(Mandatory)][hashtable]$Context,
        [int]$Depth
    )
    $key = "$Depth`0$([int]$PowerShell)`0$Cwd`0$Text"
    if (-not $Context.Memo.ContainsKey($key)) {
        $Context.Memo[$key] = Get-GuardTextDecision -Text $Text -PowerShell $PowerShell -Cwd $Cwd -Context $Context -Depth $Depth
    }
    $v = $Context.Memo[$key]
    return ($null -ne $v -and $v.Decision -eq 'deny' -and $v.Reason.StartsWith('guard: read-only-role:', [System.StringComparison]::Ordinal))
}

# One git invocation: returns @{Decision; Reason} or $null.
function Test-GuardGit {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Sub,
        [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$GitArgs,
        [Parameter(Mandatory)][string]$Cwd,
        [Parameter(Mandatory)][string[]]$Protected,
        [AllowEmptyString()][string]$Role
    )
    if ($Role -and $script:ReadOnlyDenied -ccontains $Sub) {
        return @{ Decision = 'deny'; Reason = "guard: read-only-role: $Role may not run git $Sub" }
    }
    if ($Role -and $Sub -ceq 'config' -and (Test-GuardGitConfigAliasWrite -GitArgs $GitArgs)) {
        return @{ Decision = 'deny'; Reason = "guard: read-only-role: $Role may not define git aliases" }
    }
    if ($Sub -ceq 'commit') {
        $branch = (Get-GuardRepoState -Cwd $Cwd).Branch
        if ($null -ne $branch -and $Protected -ccontains $branch) {
            return @{ Decision = 'deny'; Reason = "guard: protected-branch: git commit on $branch is blocked; create a branch first" }
        }
        return $null
    }
    if ($Sub -ceq 'push') {
        $force = $false
        $everything = ''
        $tags = $false
        $positional = New-Object -TypeName System.Collections.ArrayList
        for ($i = 0; $i -lt $GitArgs.Count; $i++) {
            $a = $GitArgs[$i]
            if ($a -ceq '--force' -or $a.StartsWith('--force-with-lease') -or (Get-GuardShortFlag -Arg $a).Contains('f')) { $force = $true }
            elseif ($a -ceq '--all' -or $a -ceq '--branches') { $everything = 'local' }
            elseif ($a -ceq '--mirror') { $everything = 'all' }
            elseif ($a -ceq '--tags') { $tags = $true }
            elseif ('-o', '--push-option', '--repo', '--receive-pack', '--exec' -ccontains $a) { $i++ }
            elseif (-not $a.StartsWith('-')) { [void]$positional.Add($a) }
        }
        $refspecs = @($positional | Select-Object -Skip 1)
        $dests = New-Object -TypeName System.Collections.ArrayList
        foreach ($r in $refspecs) {
            if ($r.StartsWith('+')) { $force = $true }
            $s = $r.TrimStart('+')
            $dst = if ($s.Contains(':')) { $s.Substring($s.IndexOf(':') + 1) } else { $s }
            if ($dst.StartsWith('refs/heads/')) { $dst = $dst.Substring(11) }
            if ($dst -ceq 'HEAD' -or $dst -ceq '@') { $dst = (Get-GuardRepoState -Cwd $Cwd).Branch }
            [void]$dests.Add($dst)
        }
        # No refspec: --all reaches every local branch, --mirror every branch (it also deletes remote ones it lacks),
        # --tags pushes only tags, otherwise the current branch.
        if (-not $refspecs.Count) {
            if ($everything -eq 'local') { foreach ($p in (Get-GuardLocalBranch -Cwd $Cwd -Protected $Protected)) { [void]$dests.Add($p) } }
            elseif ($everything) { foreach ($p in $Protected) { [void]$dests.Add($p) } }
            elseif (-not $tags) { [void]$dests.Add((Get-GuardRepoState -Cwd $Cwd).Branch) }
        }
        foreach ($dst in $dests) {
            if ($null -ne $dst -and $Protected -ccontains $dst) {
                return @{ Decision = 'deny'; Reason = "guard: protected-branch: git push to $dst is blocked; push a branch and open a pull request" }
            }
        }
        if ($force) { return @{ Decision = 'ask'; Reason = 'guard: force-push: this rewrites the remote branch; confirm it is yours' } }
        return $null
    }
    if ($Sub -ceq 'stash') {
        $action = @($GitArgs | Where-Object { -not $_.StartsWith('-') } | Select-Object -First 1)
        if ($action.Count -and ($action[0] -ceq 'list' -or $action[0] -ceq 'show')) { return $null }
        if ((Get-GuardRepoState -Cwd $Cwd).Linked) {
            return @{ Decision = 'deny'; Reason = 'guard: worktree-stash: git stash in a linked worktree is blocked; all worktrees share one stash stack' }
        }
        return $null
    }
    if ($Sub -ceq 'add') {
        foreach ($a in $GitArgs) {
            if ($a -ceq '--all' -or $a -ceq '.' -or $a -ceq './' -or (Get-GuardShortFlag -Arg $a).Contains('A')) {
                return @{ Decision = 'ask'; Reason = "guard: broad-add: git add $a stages every change; confirm nothing stray is included" }
            }
        }
    }
    return $null
}

# One command text at a wrapper depth (0 for the hook's own command): @{Decision; Reason} for the strongest rule hit
# (deny before ask), or $null.
function Get-GuardTextDecision {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
        [bool]$PowerShell,
        [Parameter(Mandatory)][string]$Cwd,
        [Parameter(Mandatory)][hashtable]$Context,
        [int]$Depth
    )
    $role = $Context.Role
    if ($Text -notmatch 'git' -and (-not $role -or $Text -notmatch 'sh|cmd|busybox')) { return $null }
    $aliasDeny = @{ Decision = 'deny'; Reason = "guard: read-only-role: $role may not define git aliases" }
    $wrapperDeny = @{ Decision = 'deny'; Reason = "guard: read-only-role: $role may not run git through a shell wrapper" }
    $cwd = $Cwd
    $cdCommands = 'cd', 'set-location', 'sl', 'chdir', 'pushd', 'push-location'
    $subshells = New-Object -TypeName System.Collections.Stack
    $ask = $null
    $spans = if ($role) { New-Object -TypeName System.Collections.ArrayList } else { $null }
    $segments = Split-GuardCommand -Text $Text -PowerShell $PowerShell -Spans $spans -ReadOnly ([bool]$role)
    for ($idx = 0; $idx -lt $segments.Count; $idx++) {
        $seg = $segments[$idx]
        if ($seg -is [string]) {
            if ($seg -eq '(') { $subshells.Push($cwd) } elseif ($subshells.Count) { $cwd = $subshells.Pop() }
            continue
        }
        $seen = if ($role) { @{ Assigns = (New-Object -TypeName System.Collections.ArrayList); Splits = (New-Object -TypeName System.Collections.ArrayList) } } else { $null }
        $words = Remove-GuardPrefix -Words $seg -ReadOnly ([bool]$role) -Seen $seen
        if ($role -and $PowerShell -and (Test-GuardPsGitEnv -Words $words)) { return $aliasDeny }
        if ($PowerShell) {
            $words = Remove-GuardAssignment -Words $words -ReadOnly ([bool]$role) -Seen $seen
            if ($role) { $words = Remove-GuardPrefix -Words $words -ReadOnly $true -Seen $seen }
        }
        if ($role) {
            foreach ($a in $seen.Assigns) {
                if (Test-GuardForbiddenGitEnvAssignment -Word $a) { return $aliasDeny }
            }
            if ($words.Count -and $script:Declarers -ccontains $words[0]) {
                for ($k = 1; $k -lt $words.Count; $k++) {
                    if (Test-GuardForbiddenGitEnvAssignment -Word $words[$k]) { return $aliasDeny }
                }
            }
            $sp = $spans[$idx]
            $candidates = New-Object -TypeName System.Collections.ArrayList
            foreach ($s in $seen.Splits) {
                $rest = Get-GuardRawText -Command $Text -Span $sp -Segment $seg -Index ($seg.Count - $s.Rest)
                [void]$candidates.Add(@{ Text = "$($s.Text) $rest"; PowerShell = $false })
            }
            $shell = if ($words.Count) { Get-GuardBasename -Word $words[0] } else { '' }
            if ($script:ShellWrappers -contains $shell) {
                if (($shell -eq 'pwsh' -or $shell -eq 'powershell') -and $words.Count -gt 1 -and
                    (Test-GuardPwshEncodedFlag -Arguments ([string[]]$words[1..($words.Count - 1)]))) {
                    return $wrapperDeny
                }
                $more = Get-GuardWrapperCandidate -Shell $shell -Words $words -Command $Text -Span $sp -Segment $seg -ShellIndex ($seg.Count - $words.Count)
                foreach ($c in $more) { [void]$candidates.Add($c) }
            }
            if ($candidates.Count -and $Depth -ge $script:MaxWrapperDepth) { return $wrapperDeny }
            foreach ($c in $candidates) {
                if (Test-GuardWrapped -Text $c.Text -PowerShell $c.PowerShell -Cwd $cwd -Context $Context -Depth ($Depth + 1)) { return $wrapperDeny }
            }
        }
        if (-not $words.Count) { continue }
        if ($cdCommands -contains $words[0].ToLowerInvariant()) {
            $target = @($words | Select-Object -Skip 1 | Where-Object { $_ -notmatch '^-(path|literalpath)$' } | Select-Object -First 1)
            if ($target.Count -and $target[0] -ne '-') { $cwd = Resolve-GuardDirectory -Base $cwd -Dir $target[0] }
            continue
        }
        if ((Get-GuardBasename -Word $words[0]) -ne 'git') { continue }
        $dir = $cwd
        $i = 1
        while ($i -lt $words.Count -and $words[$i].StartsWith('-')) {
            $o = $words[$i]
            $config = ''
            if ($o -ceq '-C') {
                $i++
                $target = if ($i -lt $words.Count) { $words[$i] } else { '.' }
                $dir = Resolve-GuardDirectory -Base $dir -Dir $target
            } elseif ($o -ceq '-c' -or $o -ceq '--config-env') {
                $i++
                if ($i -lt $words.Count) { $config = $words[$i] }
            } elseif ($o.StartsWith('--config-env=', [System.StringComparison]::Ordinal)) { $config = $o.Substring(13) }
            elseif ($o.StartsWith('-c', [System.StringComparison]::Ordinal)) { $config = $o.Substring(2) }
            elseif ('--git-dir', '--work-tree', '--namespace', '--exec-path' -ccontains $o) { $i++ }
            if ($role -and (Test-GuardGitForbiddenConfig -Value $config)) { return $aliasDeny }
            $i++
        }
        if ($i -ge $words.Count) { continue }
        $sub = $words[$i]
        # Drop redirections: a bare operator also takes its target.
        $gitArgs = New-Object -TypeName System.Collections.ArrayList
        for ($j = $i + 1; $j -lt $words.Count; $j++) {
            if ($words[$j] -match '^(\d|\*|&)?>>?|^<') {
                if ($Matches[0] -ceq $words[$j]) { $j++ }
            } else { [void]$gitArgs.Add($words[$j]) }
        }
        $verdict = Test-GuardGit -Sub $sub -GitArgs ([string[]]$gitArgs.ToArray()) -Cwd $dir -Protected $Context.Protected -Role $role
        if ($verdict -and $verdict.Decision -eq 'deny') { return $verdict }
        if ($verdict -and -not $ask) { $ask = $verdict }
    }
    return $ask
}

# Returns @{Decision; Reason} for the strongest rule hit (deny before ask), or $null to allow.
function Get-GuardDecision {
    [CmdletBinding()]
    param($Hook)
    $command = Get-GuardProperty -Object (Get-GuardProperty -Object $Hook -Name 'tool_input') -Name 'command'
    if ($command -isnot [string]) { Write-GuardWarning -Message 'no tool_input.command in the payload; allowed'; return $null }
    $agent = ("$(Get-GuardProperty -Object $Hook -Name 'agent_type')" -split ':')[-1].Trim().ToLowerInvariant()
    $role = if ('scout', 'researcher', 'refuter' -contains $agent -or $agent.StartsWith('review-')) { $agent } else { '' }
    $cwd = Get-GuardProperty -Object $Hook -Name 'cwd'
    if ($cwd -isnot [string] -or -not $cwd) { $cwd = (Get-Location).ProviderPath }
    $protected = @("$env:ORC_PROTECTED_BRANCHES" -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if (-not $protected.Count) { $protected = @('main', 'develop', 'master') }
    $powerShellTool = "$(Get-GuardProperty -Object $Hook -Name 'tool_name')" -ceq 'PowerShell'
    $context = @{
        Role      = $role
        Protected = [string[]]$protected
        Memo      = New-Object -TypeName 'System.Collections.Generic.Dictionary[string,object]'
    }
    return Get-GuardTextDecision -Text $command -PowerShell $powerShellTool -Cwd $cwd -Context $context -Depth 0
}

try {
    # UTF-8 whatever the console code page, so a non-ASCII cwd survives on Windows PowerShell 5.1.
    $utf8 = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false
    $reader = New-Object -TypeName System.IO.StreamReader -ArgumentList ([Console]::OpenStandardInput()), $utf8
    $raw = $reader.ReadToEnd()
    $hook = $raw.TrimStart([char]0xFEFF) | ConvertFrom-Json
    $verdict = Get-GuardDecision -Hook $hook
    if ($verdict) {
        @{ hookSpecificOutput = @{
            hookEventName            = 'PreToolUse'
            permissionDecision       = $verdict.Decision
            permissionDecisionReason = $verdict.Reason
        } } | ConvertTo-Json -Compress
    }
} catch {
    Write-GuardWarning -Message "$($_.Exception.Message); allowed"
}
exit 0
