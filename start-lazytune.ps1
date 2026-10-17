# Starts LazyTune locally: runs the little web server in the background (only if it is not
# already running) and opens LazyTune in its own app window in Edge or Chrome.
# Used by the desktop shortcut (via LazyTune.vbs so no console window flashes up).

param([int]$Port = 8642, [switch]$NoBrowser)

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://localhost:$Port/"

function Test-Up {
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
    return $r.StatusCode -eq 200 -and $r.Content -match 'LazyTune'
  } catch {
    return $false
  }
}

if (-not (Test-Up)) {
  Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$root\serve.ps1`"", '-Port', $Port)
  for ($i = 0; $i -lt 40 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 250 }
}

# Edge ships with Windows; Chrome is used if Edge is missing. Both support USB (Web Serial).
$candidates = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($NoBrowser) {
  Write-Host "Server up: $(Test-Up). Browser: $browser"
} elseif ($browser) {
  Start-Process -FilePath $browser -ArgumentList "--app=$url"
} else {
  Start-Process $url
}
