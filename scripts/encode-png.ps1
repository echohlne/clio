$bytes = [System.IO.File]::ReadAllBytes('D:\workspaces\clio\docs\screenshot-main.png')
$b64 = [Convert]::ToBase64String($bytes)
[System.IO.File]::WriteAllText('C:\Users\admin\AppData\Local\Temp\ss_b64.txt', $b64)
Write-Host "Done, length: $($b64.Length)"
