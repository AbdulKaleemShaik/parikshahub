# Stop the locally started platform and simulators (ports 8080 and 4000).
foreach ($p in 8080, 4000) {
  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
}
