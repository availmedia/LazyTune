# Puts a LazyTune shortcut on the Windows desktop (and in the Start menu).
# Run:  powershell -ExecutionPolicy Bypass -File make-shortcut.ps1

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$shell = New-Object -ComObject WScript.Shell
$targets = @(
  [Environment]::GetFolderPath('Desktop'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) '')
)
foreach ($folder in $targets) {
  $lnk = $shell.CreateShortcut((Join-Path $folder 'LazyTune.lnk'))
  $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
  $lnk.Arguments = "`"$root\LazyTune.vbs`""
  $lnk.WorkingDirectory = $root
  $lnk.IconLocation = "$root\icons\lazytune.ico,0"
  $lnk.Description = 'LazyTune: free Betaflight blackbox tuner'
  $lnk.Save()
  Write-Host "Shortcut created: $(Join-Path $folder 'LazyTune.lnk')"
}
