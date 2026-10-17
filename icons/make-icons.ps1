# Generates the LazyTune icons. Run:  powershell -ExecutionPolicy Bypass -File icons\make-icons.ps1
#
# The mark is one smooth stroke: a hand-drawn L whose base flows into a step-response rise,
# overshoots, dips and settles into the top of a Z, then the Z diagonal and base.
# Colours: Avail Media black and chartreuse yellow. Change $accent to retint everything.

Add-Type -AssemblyName System.Drawing
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$accent = [System.Drawing.Color]::FromArgb(255, 0xD4, 0xFF, 0x00)  # #D4FF00, sampled from the avail.media logo

# Cubic Bezier segments in a 32 x 32 design box: start, control 1, control 2, end.
$segments = @(
  @(5.8, 5.6,   6.1, 11.5,  5.6, 18.5,  6.0, 22.6),   # L stem, slightly hand drawn
  @(6.0, 22.6,  6.3, 24.4,  7.6, 24.8,  9.2, 24.8),   # rounded corner
  @(9.2, 24.8,  10.8, 24.8, 12.2, 24.7, 13.4, 24.6),  # flat baseline (the L base)
  @(13.4, 24.6, 15.4, 24.5, 16.0, 14.2, 18.0, 10.4),  # slanted rise, like a real step response
  @(18.0, 10.4, 18.8, 8.8,  19.5, 7.9,  20.5, 8.0),   # overshoot peak (below the L top)
  @(20.5, 8.0,  21.7, 8.2,  21.9, 10.4, 23.1, 10.4),  # dip under the setpoint
  @(23.1, 10.4, 24.3, 10.4, 25.0, 9.6,  26.3, 9.6),   # settles: top of the Z
  @(26.3, 9.6,  27.9, 9.6,  27.6, 11.4, 26.6, 12.6),  # rounded corner
  @(26.6, 12.6, 24.0, 16.0, 21.6, 19.6, 19.5, 22.5),  # Z diagonal
  @(19.5, 22.5, 18.6, 23.9, 19.3, 24.7, 20.8, 24.6),  # rounded corner
  @(20.8, 24.6, 23.0, 24.5, 25.4, 24.5, 27.5, 24.3)   # Z base
)

function Draw([int]$size, [string]$file, [bool]$maskable) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  # Black tile with a faint top sheen, like the app's glass panels.
  $rect = New-Object System.Drawing.RectangleF 0, 0, $size, $size
  $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 24, 25, 22)), ([System.Drawing.Color]::FromArgb(255, 5, 5, 5)), 90
  if ($maskable) {
    $g.FillRectangle($bg, 0, 0, $size, $size)
    $inset = $size * 0.2
  } else {
    $r = $size * 0.22
    $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
    $gp.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90)
    $gp.AddArc($size - 2 * $r, 0, 2 * $r, 2 * $r, 270, 90)
    $gp.AddArc($size - 2 * $r, $size - 2 * $r, 2 * $r, 2 * $r, 0, 90)
    $gp.AddArc(0, $size - 2 * $r, 2 * $r, 2 * $r, 90, 90)
    $gp.CloseFigure()
    $g.FillPath($bg, $gp)
    $edge = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(40, 255, 255, 255)), ([float]([math]::Max(1, $size / 128)))
    $g.DrawPath($edge, $gp)
    $inset = $size * 0.1
  }
  $s = ($size - 2 * $inset) / 32.0
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  foreach ($seg in $segments) {
    $pt = { param($i) New-Object System.Drawing.PointF ([float]($inset + $seg[$i] * $s)), ([float]($inset + $seg[$i + 1] * $s)) }
    $path.AddBezier((& $pt 0), (& $pt 2), (& $pt 4), (& $pt 6))
  }
  # Soft glow: several faint, widening passes under the stroke
  foreach ($k in 1..6) {
    $glow = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(7, $accent.R, $accent.G, $accent.B)), ([float]((2.7 + 1.1 * $k) * $s))
    $glow.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $glow.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $glow.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $g.DrawPath($glow, $path)
  }
  $pen = New-Object System.Drawing.Pen $accent, ([float](2.7 * $s))
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawPath($pen, $path)
  $bmp.Save((Join-Path $dir $file), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
}

Draw 192 'icon-192.png' $false
Draw 512 'icon-512.png' $false
Draw 512 'icon-maskable-512.png' $true
Draw 180 'apple-touch-icon.png' $true
# Multi-size ICO (PNG entries, Windows Vista and later) for the desktop shortcut, so Windows
# never has to shrink the 256 px image for the desktop, taskbar or Start menu.
$icoSizes = @(16, 24, 32, 48, 64, 128, 256)
$pngs = foreach ($n in $icoSizes) {
  Draw $n "ico-$n.png" $false
  , [IO.File]::ReadAllBytes((Join-Path $dir "ico-$n.png"))
  Remove-Item (Join-Path $dir "ico-$n.png")
}
$ms = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $ms
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]$icoSizes.Count)
$offset = 6 + 16 * $icoSizes.Count
for ($i = 0; $i -lt $icoSizes.Count; $i++) {
  $n = $icoSizes[$i] % 256   # 0 means 256
  $w.Write([byte]$n); $w.Write([byte]$n); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]$pngs[$i].Length); $w.Write([UInt32]$offset)
  $offset += $pngs[$i].Length
}
foreach ($p in $pngs) { $w.Write($p) }
$w.Flush()
[IO.File]::WriteAllBytes((Join-Path $dir 'lazytune.ico'), $ms.ToArray())

# Same curves as an SVG path, for the page logo.
$d = 'M{0} {1}' -f $segments[0][0], $segments[0][1]
foreach ($seg in $segments) { $d += (' C{0} {1} {2} {3} {4} {5}' -f $seg[2], $seg[3], $seg[4], $seg[5], $seg[6], $seg[7]) }
$d | Set-Content -Path (Join-Path $dir 'mark-path.txt') -Encoding ascii
Write-Host 'Icons written.'
