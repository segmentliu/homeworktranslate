$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$result = @{
  empty = $false
  formats = @()
  text = ''
  html = ''
  json = ''
  rtf = ''
  images = @()
  files = @()
}
try {
  $d = [System.Windows.Forms.Clipboard]::GetDataObject()
  if ($null -eq $d) {
    $result.empty = $true
  } else {
    $result.formats = @($d.GetFormats())
    try {
      if ($d.GetDataPresent('UnicodeText')) { $result.text = [string]$d.GetData('UnicodeText') }
      elseif ($d.GetDataPresent('Text')) { $result.text = [string]$d.GetData('Text') }
    } catch {}
    foreach ($fmt in @('HTML Format', 'json', 'Rich Text Format')) {
      try {
        if ($d.GetDataPresent($fmt)) {
          $v = $d.GetData($fmt)
          if ($v -is [System.IO.MemoryStream]) {
            $bytes = $v.ToArray()
            $s = [System.Text.Encoding]::UTF8.GetString($bytes)
          } else {
            $s = [string]$v
          }
          if ($fmt -eq 'HTML Format') { $result.html = $s }
          elseif ($fmt -eq 'json') { $result.json = $s }
          elseif ($fmt -eq 'Rich Text Format') { $result.rtf = $s }
        }
      } catch {}
    }
    $hasBitmap = $false
    foreach ($f in @('Bitmap', 'DeviceIndependentBitmap', 'System.Drawing.Bitmap')) {
      if ($d.GetDataPresent($f)) { $hasBitmap = $true; break }
    }
    if ($hasBitmap) {
      try {
        $bmp = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -ne $bmp) {
          $ms = New-Object System.IO.MemoryStream
          $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $result.images += [Convert]::ToBase64String($ms.ToArray())
        }
      } catch {}
    }
    try {
      if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
        $fl = [System.Windows.Forms.Clipboard]::GetFileDropList()
        foreach ($p in $fl) { $result.files += [string]$p }
      }
    } catch {}
  }
} catch {
  $result.empty = $true
}
$result | ConvertTo-Json -Depth 6 -Compress
