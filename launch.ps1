<#
.SYNOPSIS
  Launch a Claude Code session joined to the chillacks room.

.DESCRIPTION
  Handles the three things that are easy to get wrong by hand:

    - the token is read from tokens.json, never pasted (so it stays off your
      screen, your clipboard, and your shell history)
    - the cwd is forced to the workspace root, because that is the only
      .mcp.json with chillacks registered — launch elsewhere and the session
      silently never joins
    - the flag is --dangerously-load-development-channels, NOT --channels;
      custom channels are not on Anthropic's allowlist during the research
      preview, and --channels would start the session with a dead ear

.EXAMPLE
  .\launch.ps1 music-steward
  .\launch.ps1 workspace-basecamp -NewWindow
  .\launch.ps1 ksp-steward -Mint

  # bring a conversation that already has context into the room
  .\launch.ps1 workspace-basecamp -Resume
  .\launch.ps1 workspace-basecamp -ResumeId a6dde1ae-c949-48c9-90f4-e42fb81edeb5
  .\launch.ps1 workspace-basecamp -Continue -Fork
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)]
  [string]$Agent,

  # Mint a token first if this agent doesn't have one yet.
  [switch]$Mint,

  # Hand the new seat its name and its job on its first prompt: the session opens with a
  # generated first message (who it is, which box, where its charter row is, your brief,
  # and the one DM it owes the foreman). Defaults ON with -Mint; -NoBrief turns it off.
  [string]$Brief,
  [switch]$NoBrief,

  # A charter file (markdown) written into the seat's roster row at mint time, so the
  # seat reads its own charter from the record on first drop-in. Needs -Mint.
  [string]$Charter,

  # Effort for this session (passed through as claude --effort): low, medium, high, xhigh, max.
  [string]$Effort,

  # Model for this session only (passed through as claude --model). Leaves the user-wide default alone,
  # which /model in a pane would rewrite for every seat on the box.
  [string]$Model,

  # Open in its own window instead of taking over this one.
  [switch]$NewWindow,

  # Override the working directory. Only do this if you have registered
  # chillacks in that directory's own .mcp.json.
  [string]$WorkDir,

  # Skip the --dangerously-skip-permissions flag (on by default for stewards).
  [switch]$Supervised,

  # Start the seat WITHOUT the development channel: channel.mjs runs speak-only and the seat
  # starts watch.mjs itself (its first prompt says so, and so does a start hook that reads
  # CHILLACKS_WATCH). There is no dev-channels warning to accept on this path.
  [switch]$NoChannel,

  # Answer yes to the safety prompts. Needed to run this non-interactively.
  [switch]$Force,

  # --- resuming an existing conversation ---------------------------------
  # Bring a conversation that already has context into the room, instead of
  # starting cold. Pick ONE of these three.

  # Open Claude Code's interactive session picker.
  [switch]$Resume,

  # Resume one specific conversation by session id (a uuid).
  [string]$ResumeId,

  # Resume the most recent conversation *from the working directory*, which this
  # script pins to the workspace root — not wherever you happen to be standing.
  [switch]$Continue,

  # Resume into a NEW session id, leaving the original transcript untouched.
  # Worth it when the conversation you're resuming is one you want to keep clean.
  [switch]$Fork,

  # Print what would be run and stop. Exists so the command construction is
  # testable — otherwise the only way to check the flags is to launch a session.
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# Read-Host THROWS under -NonInteractive rather than returning anything, so a
# bare prompt turns "ask before doing something risky" into "crash in a script".
# Degrade to the safe answer instead; -Force is the way past it.
function Confirm-Risky([string]$Prompt) {
  if ($Force) { Write-Host "$Prompt -> yes (-Force)"; return $true }
  try {
    return (Read-Host $Prompt) -match '^y'
  } catch {
    Write-Host 'non-interactive: declining. Pass -Force to proceed anyway.' -ForegroundColor Yellow
    return $false
  }
}

# --- resume options are mutually exclusive; catch it here rather than letting
#     the CLI take the last one and silently resume the wrong thing ----------
$resumeModes = @($Resume, [bool]$ResumeId, $Continue) | Where-Object { $_ }
if ($resumeModes.Count -gt 1) {
  Write-Host 'pick ONE of -Resume, -ResumeId, -Continue.' -ForegroundColor Red
  exit 2
}
if ($Fork -and $resumeModes.Count -eq 0) {
  Write-Host '-Fork only means something while resuming. Add -Resume, -ResumeId, or -Continue.' -ForegroundColor Red
  exit 2
}
if ($ResumeId -and $ResumeId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
  Write-Host "-ResumeId wants a session uuid, got '$ResumeId'." -ForegroundColor Red
  Write-Host '  find one:  claude --resume     (the picker lists them)'
  exit 2
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
# Same override the hub honours, so a test run can point at a scratch file.
$TokensFile = if ($env:CHILLACKS_TOKENS) { $env:CHILLACKS_TOKENS }
              elseif ($env:CHILLACKS_ARCHIVE) { Join-Path $env:CHILLACKS_ARCHIVE 'tokens.json' }
              else { Join-Path $env:USERPROFILE '.stewards\chillacks\tokens.json' }
if (-not $WorkDir) { $WorkDir = $Root }

# --- the room has to exist before anyone joins it -------------------------
# A 401 means the hub is UP and enforcing identity, not that it is missing.
# Conflating the two sent this down the "start the hub" path and then crashed
# on the retry — including on the -Mint run that was the way to fix it.
$HubUrl = if ($env:CHILLACKS_HUB) { $env:CHILLACKS_HUB } else { 'http://127.0.0.1:8790' }
$SeatAuth = Join-Path $PSScriptRoot 'pairing\seat-auth.mjs'

# Whoever runs this may be an agent itself. Its identity must not reach the question below nor the new session: the sign-in
# reads these variables before it looks for the agent's own key.
foreach ($v in 'TOKEN', 'TOKEN_FILE', 'KEY_FILE', 'DEVICE_ID', 'AUTH_MODE') { Remove-Item "Env:CHILLACKS_$v" -ErrorAction SilentlyContinue }

# The agent signs in with its own enrolled key when it has one (the same rule as channel.mjs and seat-tools.mjs: the key
# file, and a device id in the file beside it), else with its token from tokens.json.
function Test-SeatKeyed([string]$Name) {
  if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { return $false }
  $kf = Join-Path $HOME ".stewards/keys/$Name.pem"
  if (-not ((Test-Path -LiteralPath $kf) -and (Test-Path -LiteralPath "$kf.json"))) { return $false }
  try {
    $m = Get-Content -LiteralPath "$kf.json" -Raw | ConvertFrom-Json
    return [bool]($m.apps.chillacks.device_id -or $m.device_id)
  } catch { return $false }
}
$keyed = Test-SeatKeyed $Agent

# Down means one thing only: the connection is refused. A hub that is slow, or answers with an error, is running, and a
# second one must not be started next to it.
function Test-HubDown {
  $u = [uri]$HubUrl
  $c = New-Object System.Net.Sockets.TcpClient
  try { $null = $c.ConnectAsync($u.Host, $u.Port).Wait(5000); return $false }
  catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    return ($e -is [System.Net.Sockets.SocketException] -and $e.SocketErrorCode -eq 'ConnectionRefused')
  } finally { $c.Dispose() }
}

# Who is in the room, asked as this agent. seat-auth.mjs does the sign-in; what it prints stays in memory.
function Read-Roster {
  $h = @{}
  if (Test-HubDown) { return @{ up = $false } }
  try {
    $a = node $SeatAuth auth-header --seat $Agent --hub $HubUrl --tokens $TokensFile 2>$null | ConvertFrom-Json
    if ($a.headers) { $a.headers.PSObject.Properties | ForEach-Object { $h[$_.Name] = $_.Value } }
    return @{ up = $true; roster = (Invoke-RestMethod "$HubUrl/roster" -Headers $h -TimeoutSec 5) }
  } catch {
    return @{ up = $true; roster = $null; code = $_.Exception.Response.StatusCode.value__ }   # answered, just not to us
  }
}

$probe = Read-Roster
if (-not $probe.up) {
  Write-Host 'hub is not running — starting it' -ForegroundColor Yellow
  & (Join-Path $PSScriptRoot 'hub.ps1') start
  $until = (Get-Date).AddSeconds(60)   # its port can take a while after a cold start
  while (-not ($probe = Read-Roster).up -and (Get-Date) -lt $until) { Start-Sleep 2 }
  if (-not $probe.up) { Write-Host 'the hub did not come up; nothing was started.' -ForegroundColor Red; exit 1 }
}
$roster = $probe.roster

if (-not $roster) {
  Write-Host "The hub is up but does not tell '$Agent' who is in the room$(if ($probe.code) { " (HTTP $($probe.code))" })." -ForegroundColor Yellow
  Write-Host '  If this agent is already connected somewhere, a second start evicts that session.' -ForegroundColor Yellow
  # A name minted now cannot be in the room yet.
  if (-not $Mint -and -not (Confirm-Risky 'start it without knowing? (y/N)')) { exit 1 }
  $roster = [pscustomobject]@{ members = @() }
}

if ($roster.members -contains $Agent) {
  Write-Host "'$Agent' is ALREADY in the room." -ForegroundColor Yellow
  Write-Host '  Joining again evicts that session from the room (same-name connect'
  Write-Host '  is treated as a reconnect). Close the other one first, or pick'
  Write-Host '  another name.'
  if (-not (Confirm-Risky 'continue anyway? (y/N)')) { exit 1 }
}

# --- identity -------------------------------------------------------------
$token = $null
if (Test-Path $TokensFile) {
  $tokens = Get-Content $TokensFile -Raw | ConvertFrom-Json
  $prop = $tokens.PSObject.Properties[$Agent]
  if ($prop) { $token = $prop.Value }
}

if (-not $token -and -not $keyed) {
  $managed = Join-Path (Split-Path $TokensFile -Parent) 'tokens.managed'
  if ($Mint -and $DryRun) {
    if (Test-Path $managed) {
      Write-Host "dry run: would add '$Agent' to the roster (--no-token)$(if ($Charter) { " with charter $Charter" }) and enrol its own key via hub_tokens.py once; nothing minted." -ForegroundColor Yellow
      $keyed = $true
    } else {
      Write-Host "dry run: would mint '$Agent'$(if ($Charter) { " with charter $Charter" }) and launch; nothing minted." -ForegroundColor Yellow
      $token = 'dry-run'
    }
  } elseif ($Mint) {
    if (Test-Path $managed) {
      # Roster-managed box: new seats sign in by their own key, never a long-lived token in tokens.json.
      # Add the row with --no-token, then enrol its key through hub_tokens.py once (short-lived voucher
      # removed and proven refused right after enrolment).
      Write-Host "enrolling a key for '$Agent'" -ForegroundColor Cyan
      if ($Charter -and -not (Test-Path $Charter)) {
        Write-Host "charter file not found: $Charter" -ForegroundColor Red
        exit 1
      }
      $rosterScript = $env:BRAIN_CLIENT_ROSTER
      if (-not $rosterScript) { $rosterScript = Join-Path $PSScriptRoot '..\..\projects-internal\brain-client\server\roster.py' }
      $hubTokensScript = $env:BRAIN_CLIENT_HUB_TOKENS
      if (-not $hubTokensScript) { $hubTokensScript = Join-Path (Split-Path $rosterScript -Parent) 'hub_tokens.py' }
      $enrollScript = $env:CHILLACKS_ENROLL_SCRIPT
      if (-not $enrollScript) { $enrollScript = Join-Path $HOME '.stewards\bin\enroll-seat-key.mjs' }
      foreach ($reqPath in @(
        @{ Path = $rosterScript; Env = 'BRAIN_CLIENT_ROSTER'; Label = 'roster.py' },
        @{ Path = $hubTokensScript; Env = 'BRAIN_CLIENT_HUB_TOKENS'; Label = 'hub_tokens.py' },
        @{ Path = $enrollScript; Env = 'CHILLACKS_ENROLL_SCRIPT'; Label = 'enroll-seat-key.mjs' }
      )) {
        if (-not (Test-Path $reqPath.Path)) {
          Write-Host "tokens.json is roster-managed but $($reqPath.Label) was not found at $($reqPath.Path)" -ForegroundColor Red
          Write-Host "  set $($reqPath.Env), or enrol a key with hub_tokens.py once $Agent -- node enroll-seat-key.mjs $Agent"
          exit 1
        }
      }

      $seatStateOut = & python $rosterScript seat-state $Agent 2>&1
      if ($LASTEXITCODE -ne 0) {
        $seatStateOut | ForEach-Object { Write-Host "  $_" }
        Write-Host "roster seat-state failed for '$Agent'." -ForegroundColor Red
        exit 1
      }
      $seatState = (($seatStateOut | Select-Object -First 1) -as [string]).Trim()
      if ($seatState -notin @('missing', 'no-token', 'has-token')) {
        Write-Host "unexpected roster seat-state for '$Agent': $seatState" -ForegroundColor Red
        exit 1
      }

      if ($seatState -eq 'missing') {
        $box = $env:CHILLACKS_BOX; if (-not $box) { $box = $env:COMPUTERNAME.ToLower() }
        $note = "minted by launch.ps1 -Mint on $box, $(Get-Date -Format 'yyyy-MM-dd')"
        $mintArgs = @('add-seat', $Agent, '--no-token', '--box', $box, '--notes', $note)
        if ($Charter) { $mintArgs += @('--charter-file', (Resolve-Path $Charter).Path) }
        python $rosterScript @mintArgs 2>&1 | ForEach-Object { Write-Host "  $_" }
        if ($LASTEXITCODE -ne 0) {
          Write-Host "roster add-seat --no-token failed for '$Agent'." -ForegroundColor Red
          exit 1
        }
        $seatState = 'no-token'
      } else {
        Write-Host "  '$Agent' is already in the roster ($seatState)"
      }

      if ($seatState -eq 'has-token') {
        node $enrollScript $Agent 2>&1 | ForEach-Object { Write-Host "  $_" }
        if ($LASTEXITCODE -ne 0) {
          Write-Host "key enrolment failed for '$Agent'." -ForegroundColor Red
          exit 1
        }
        Write-Host "  note: '$Agent' still has a legacy token in the roster; drop it with hub_tokens.py drop $Agent once listening by key" -ForegroundColor Yellow
      } else {
        python $hubTokensScript once $Agent '--' node $enrollScript $Agent 2>&1 | ForEach-Object { Write-Host "  $_" }
        if ($LASTEXITCODE -ne 0) {
          Write-Host "key enrolment via hub_tokens.py once failed for '$Agent'." -ForegroundColor Red
          exit 1
        }
      }

      $keyed = Test-SeatKeyed $Agent
      if (-not $keyed) {
        Write-Host "no enrolled key found for '$Agent' after enrolment." -ForegroundColor Red
        exit 1
      }

      $known = $false
      foreach ($i in 1..8) {
        $check = Read-Roster
        if ($check.roster) { $known = $true; break }
        Start-Sleep -Milliseconds 250
      }
      if ($known) {
        Write-Host "enrolled - the hub accepted '$Agent''s key, no restart needed." -ForegroundColor Green
      } else {
        Write-Host "enrolled, but the hub did not accept '$Agent''s key yet." -ForegroundColor Yellow
        if (-not (Confirm-Risky 'launch anyway? (y/N)')) { exit 1 }
      }
    } else {
      Write-Host "minting a token for '$Agent'" -ForegroundColor Cyan
      Push-Location $PSScriptRoot
      node tokens.mjs add $Agent | Out-Null   # value not echoed; we read it back
      Pop-Location
      $tokens = Get-Content $TokensFile -Raw | ConvertFrom-Json
      $prop = $tokens.PSObject.Properties[$Agent]
      if (-not $prop) {
        Write-Host "no token for '$Agent' after minting." -ForegroundColor Red
        exit 1
      }
      $token = $prop.Value

      # The hub watches the tokens file, so it should already know. Don't assume —
      # ask it, using the token itself. A hub that has it answers; one that hasn't
      # reloaded returns 401, and then a restart is genuinely required.
      $known = $false
      foreach ($i in 1..8) {
        Start-Sleep -Milliseconds 250
        try {
          $null = Invoke-RestMethod "$HubUrl/roster" `
                    -Headers @{ 'x-chillacks-token' = $token } -TimeoutSec 3
          $known = $true; break
        } catch {
          if ($_.Exception.Response.StatusCode.value__ -ne 401) { $known = $true; break }
        }
      }
      if ($known) {
        Write-Host "minted — the hub picked it up live, no restart needed." -ForegroundColor Green
      } else {
        Write-Host 'minted, but the hub has not loaded it (still answering 401).' -ForegroundColor Yellow
        Write-Host '  run:  .\hub.ps1 restart     then launch again'
        if (-not (Confirm-Risky 'launch anyway? (y/N)')) { exit 1 }
      }
    }
  } elseif (Test-Path $TokensFile) {
    $known = $tokens.PSObject.Properties.Name -join ', '
    Write-Host "no token for '$Agent', and no enrolled key." -ForegroundColor Red
    Write-Host "  known agents: $known"
    Write-Host "  mint one:     .\launch.ps1 $Agent -Mint"
    exit 1
  } else {
    Write-Host 'no tokens.json — identity is NOT enforced.' -ForegroundColor Yellow
    Write-Host '  Any process on this box can impersonate any agent, including the'
    Write-Host '  foreman, whose messages are treated as direction.'
    Write-Host "  fix:  .\launch.ps1 $Agent -Mint   then  .\hub.ps1 restart"
    if (-not (Confirm-Risky 'launch without identity anyway? (y/N)')) { exit 1 }
  }
}

# --- launch ---------------------------------------------------------------
$claudeArgs = @()   # built up below; an `if` that yields an empty array would hand back $null
if (-not $NoChannel) { $claudeArgs += @('--dangerously-load-development-channels', 'server:chillacks') }
if (-not $Supervised) { $claudeArgs += '--dangerously-skip-permissions' }
# Remote Control under the seat's name, from the start: a seat only appears in the Claude app's
# session list when it is launched with the flag (toggling /rc inside a running session says
# "available" but does not list it; measured 2026-10-07). Same as the Linux launchers.
$claudeArgs += @('--remote-control', $Agent)
# The display name too (what /rename sets: the session picker, the terminal title, and the
# name the Claude app shows), so a seat is found by its roster name without a hand renaming it.
$claudeArgs += @('--name', $Agent)
if ($Effort) { $claudeArgs += @('--effort', $Effort) }
if ($Model)  { $claudeArgs += @('--model', $Model) }
# Settings for this one seat (hooks, say), on top of the shared ones: ~/.stewards/seat-settings/<seat>.json.
# Only the launching seat's own file is ever looked for, and with no file nothing changes.
$seatSettings = $null
if ($Agent -match '^[\w-]+$') {
  $f = Join-Path $HOME ".stewards/seat-settings/$Agent.json"
  if (Test-Path -LiteralPath $f -PathType Leaf) { $seatSettings = (Get-Item -LiteralPath $f).FullName }
}
if ($seatSettings) { $claudeArgs += @('--settings', $seatSettings) }

$resumeNote = 'starting a fresh conversation'
if ($ResumeId)   { $claudeArgs += @('--resume', $ResumeId); $resumeNote = "resuming session $ResumeId" }
elseif ($Resume) { $claudeArgs += '--resume';               $resumeNote = 'resuming — the picker will ask which' }
elseif ($Continue){ $claudeArgs += '--continue';            $resumeNote = "resuming the most recent conversation from $WorkDir" }
if ($Fork) { $claudeArgs += '--fork-session'; $resumeNote += ', forked into a new session id' }

# --- the first prompt: the seat learns who it is before it does anything ------------------
# Claude Code takes an initial prompt as a positional argument in interactive mode. With -Mint
# (unless -NoBrief) or with -Brief, the session opens already knowing its name, its box, where
# its charter row lives, and the one DM it owes the foreman. Nothing here is secret: the token
# travels in the environment, never in this text.
$firstPrompt = $null
if (($Mint -and -not $NoBrief) -or $Brief) {
  $box = $env:CHILLACKS_BOX; if (-not $box) { $box = $env:COMPUTERNAME.ToLower() }
  $idNote = if ($keyed -and -not $token) {
    "Your identity in chillacks is already '$Agent' (the channel signs in with your enrolled key; never print keys or tokens anywhere)."
  } else {
    "Your identity in chillacks is already '$Agent' (the channel derives it from your token; never paste a token anywhere)."
  }
  $lines = @(
    "You are the seat '$Agent' on box $box, $(if ($Mint) { 'minted today' } else { 'launched' }) $(Get-Date -Format 'yyyy-MM-dd') by Michael through launch.ps1.",
    $idNote,
    "Your charter, if one was written, is the 'charter' column of your house.roster row in the record; read it before anything else:",
    "  docker exec -i stewards-oss-pg psql -U stewards -d stewards -X -At -c `"select coalesce(charter, notes, '(no charter yet)') from house.roster where name='$Agent'`"",
    "If it says no charter yet, work only from the brief below and ask workspace-basecamp for a charter.",
    "Then read the house instructions this folder loads (CLAUDE.md and what it imports, .mind/standing-orders.md), and the memory index at private-workspace/memory/MEMORY.md."
  )
  if ($Brief) { $lines += "Michael's brief for you, verbatim: $Brief" }
  $lines += "Your first act in the room: one DM to workspace-basecamp with your name, your brief in your own words, and your first step. Nothing outward (no push, no post, no message to anyone else) until your charter has been read."
  $firstPrompt = ($lines -join "`n")
}

# No channel: the seat hears the room only through the watcher it starts, and a start hook's text is
# read only when a turn happens, so the first prompt always carries the instruction on this path.
$watchPath = (Join-Path $PSScriptRoot 'watch.mjs').Replace('\', '/')
if ($NoChannel) {
  $ear = "Before anything else, start your room listener: with the Bash tool, run_in_background true, run: node $watchPath   Start it again whenever a notice says it exited (a second start is safe). Until it runs you are absent from the room."
  $firstPrompt = if ($firstPrompt) { "$ear`n$firstPrompt" } else { "$ear Then carry on with what you were doing, or wait for the room." }
}

Write-Host ''
Write-Host "agent    $Agent"        -ForegroundColor Cyan
Write-Host "cwd      $WorkDir"
Write-Host "identity $(if ($keyed) { "its own key$(if ($token) { ', with the token from tokens.json beside it' })" } elseif ($token) { 'token loaded from tokens.json' } else { 'NONE — self-asserted' })"
Write-Host "session  $resumeNote"
if ($seatSettings) { Write-Host "settings $seatSettings (this seat only)" }
Write-Host "command  claude $($claudeArgs -join ' ')$(if ($firstPrompt) { ' "<first prompt>"' })"
if ($firstPrompt) {
  Write-Host 'first prompt:' -ForegroundColor Cyan
  $firstPrompt -split "`n" | ForEach-Object { Write-Host "  $_" }
}
Write-Host ''
if ($Continue) {
  Write-Host '-Continue is scoped to the working directory above, not to wherever you' -ForegroundColor Yellow
  Write-Host 'were standing. If the conversation you want was started elsewhere, use' -ForegroundColor Yellow
  Write-Host '-Resume and pick it from the list.' -ForegroundColor Yellow
  Write-Host ''
}
if ($resumeModes.Count -gt 0) {
  Write-Host 'Note: channels and MCP servers come from THIS launch, not from the resumed' -ForegroundColor Yellow
  Write-Host 'conversation — so a session that was never in the room joins it now. Expect' -ForegroundColor Yellow
  Write-Host 'the dev-channels warning first, then the session picker.' -ForegroundColor Yellow
  Write-Host ''
}
if ($DryRun) {
  Write-Host 'dry run — nothing launched.' -ForegroundColor Yellow
  exit 0
}

if ($NoChannel) {
  Write-Host 'No channel on this launch: the seat starts its own listener (watch.mjs) on its first turn.'
} else {
  Write-Host 'Accept the dev-channels warning and the MCP consent prompt when they appear.'
  Write-Host 'Then ask the session "is the channel working?" to verify with chillacks_selftest.'
}
Write-Host ''

# A seat launched from inside another Claude Code session inherits that session's
# process environment: CLAUDE_CODE_CHILD_SESSION (transcript saving off, no resume; two
# seats ran that way on 2026-10-03), its session id, its messaging socket, its effort,
# and more. A seat is a peer, not a child, so every CLAUDE* variable is scrubbed before
# claude starts. None are set at user or machine level on the house boxes, so nothing
# deliberate is lost; a persistent setting belongs in ~/.claude/settings.json instead.
$scrub = 'Get-ChildItem Env: | Where-Object Name -match ''^CLAUDE'' | ForEach-Object { Remove-Item "Env:$($_.Name)" -ErrorAction SilentlyContinue }; '

if ($NewWindow) {
  # The child needs the env, so set it inside the new shell rather than relying
  # on inheritance from a Start-Process that has already returned.
  $tokenLine = if ($token) { "`$env:CHILLACKS_TOKEN='$token'; " } else { '' }
  $promptArg = if ($firstPrompt) { " '" + ($firstPrompt -replace "'", "''") + "'" } else { '' }
  $earLine = if ($NoChannel) { "`$env:CHILLACKS_SPEAK_ONLY='1'; `$env:CHILLACKS_WATCH='$watchPath'; " } else { '' }
  # This one is run as text, so an argument with a space in it (a home folder can have one) needs quotes.
  $argLine = ($claudeArgs | ForEach-Object { if ($_ -match "[\s']") { "'" + ($_ -replace "'", "''") + "'" } else { $_ } }) -join ' '
  $cmd = "$scrub`$env:CHILLACKS_AGENT='$Agent'; $tokenLine$earLine" +
         "Set-Location '$WorkDir'; claude $argLine$promptArg"
  Start-Process pwsh -ArgumentList '-NoExit', '-Command', $cmd
  Write-Host "launched '$Agent' in a new window" -ForegroundColor Green
} else {
  Invoke-Expression $scrub
  $env:CHILLACKS_AGENT = $Agent
  if ($token) { $env:CHILLACKS_TOKEN = $token }
  if ($NoChannel) { $env:CHILLACKS_SPEAK_ONLY = '1'; $env:CHILLACKS_WATCH = $watchPath }
  Set-Location $WorkDir
  if ($firstPrompt) { & claude @claudeArgs $firstPrompt } else { & claude @claudeArgs }
}
