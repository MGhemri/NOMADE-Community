# NOMADE Windows first-install client. Uses Windows OpenSSH + curl + Edge/Chrome.
# No Node.js or Git required on Windows. Run from an interactive PowerShell terminal.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Server,
  [Parameter(Mandatory=$true)][string]$User,
  [Parameter(Mandatory=$true)][string]$Ref
)
$ErrorActionPreference = 'Stop'
if ($Server -notmatch '^(?=.{1,253}$)[A-Za-z0-9][A-Za-z0-9.-]*$' -or $Server.Contains('..')) { throw 'Invalid server hostname or IPv4 address.' }
if ($User -cnotmatch '^[a-z_][a-z0-9_-]{0,31}$') { throw 'Invalid Linux user name.' }
if ($Ref -cnotmatch '^[0-9a-f]{40}$') { throw 'An exact published Git commit is required.' }
$ssh = (Get-Command ssh.exe -ErrorAction Stop).Source
$curl = (Get-Command curl.exe -ErrorAction Stop).Source
$browser = @(
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path "${env:ProgramFiles(x86)}" 'Microsoft\Edge\Application\msedge.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $browser) { throw 'Microsoft Edge or Google Chrome is required on this PC.' }
Write-Host 'NOMADE - guided first installation'
Write-Host "Target: $User@$Server (fresh dedicated server only)"
Write-Host 'The SSH server key must be verified. After a reimage, compare the new fingerprint on the Pi before accepting it.'
Write-Host 'This installs packages and NOMADE on the server and opens a private SSH tunnel on local port 8443.'
Write-Host 'Tailscale login/registration and certificate consent remain yours. Never share setup links.'
if ((Read-Host 'Continue? [y/N]') -notmatch '^[yY]$') { return }
# SSH retains normal server identity verification; no automatic known_hosts deletion.
# Remote shell input contains only the validated commit hash.
$remote = @'
set -eu
echo "Preparing NOMADE. Enter your Linux password if sudo requests it."
sudo -v
if ! command -v git >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y git
fi
if [ -e "$HOME/NOMADE-Community" ]; then
  cd "$HOME/NOMADE-Community"
  test "$(git remote get-url origin)" = "https://github.com/nomade-project/NOMADE-Community.git"
  test "$(git rev-parse HEAD)" = "__REF__"
  test -z "$(git status --porcelain)"
  echo "Reusing the same clean, pinned checkout."
else
  git clone --no-checkout https://github.com/nomade-project/NOMADE-Community.git "$HOME/NOMADE-Community"
  cd "$HOME/NOMADE-Community"
  git checkout --detach __REF__
fi
bash -n install.sh
echo "Enter y to confirm the server installation, and follow the Tailscale prompts."
sudo bash install.sh --client-handoff </dev/tty
'@
$remote = $remote.Replace('__REF__', $Ref).Replace("`r", '')
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remote))
$remoteCommand = "printf %s $encoded | base64 -d | bash"
$profileRoot = Join-Path $env:LOCALAPPDATA 'NOMADE'
New-Item -ItemType Directory -Path $profileRoot -Force | Out-Null
$authProfile = Join-Path $profileRoot 'tailscale-auth'
$opened = $false
# A remote PTY preserves interactive sudo, QR and consent; the local output handler
# opens browser URLs only for narrowly validated trusted destinations.
& $ssh -tt -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=ask -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L '127.0.0.1:8443:127.0.0.1:8443' -- "$User@$Server" $remoteCommand | ForEach-Object {
  $line = [string]$_
  if ($line -match '^NOMADE_CLIENT_READY (https://([a-z0-9][a-z0-9.-]*\.ts\.net):8443/admin/setup\?token=[A-Za-z0-9_-]{43})\s*$') {
    if ($opened) { return }
    $url = $Matches[1]
    $dns = $Matches[2]
    # HTTPS trust + original hostname must work through the tunnel before opening.
    & $curl -q --noproxy '*' --silent --show-error --fail --max-time 10 --resolve "${dns}:8443:127.0.0.1" "https://${dns}:8443/admin" -o NUL
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Secure browser probe failed. Keep the console private; inspect SSH and the server status.'; return }
    $profile = Join-Path $profileRoot ('console-' + $dns)
    $argsForBrowser = @("--user-data-dir=`"$profile`"", '--no-first-run', '--new-window', "--host-resolver-rules=`"MAP $dns 127.0.0.1`"", $url)
    Start-Process -FilePath $browser -ArgumentList $argsForBrowser
    $opened = $true
    Write-Host 'NOMADE opened in your browser. Keep this terminal open while you use it.'
  } elseif ($line.Trim() -match '^https://login\.tailscale\.com/a/[A-Za-z0-9_-]+$') {
    $auth = $line.Trim()
    Write-Host 'Tailscale authorization opened in a private browser window. Choose your account or register.'
    Start-Process -FilePath $browser -ArgumentList @("--user-data-dir=`"$authProfile`"", '--incognito', '--inprivate', '--new-window', $auth)
  } else {
    Write-Host $line
  }
}
if ($LASTEXITCODE -ne 0) { throw 'SSH or server installation stopped. Do not erase data; inspect the preceding message.' }
