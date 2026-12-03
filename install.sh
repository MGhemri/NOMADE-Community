#!/usr/bin/env bash
# NOMADE native first-install candidate. Dedicated, fresh Debian hosts only.
# No automatic public exposure, no updates or overwrites of existing instances.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
die() { printf '\nNOMADE: %s\n' "$*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }
client_handoff=0
rpi_connect=0
public_console=1
agent_memory=1
chatgpt_args=()
for arg in "$@"; do
  case "$arg" in
    --client-handoff) client_handoff=1;;
    --rpi-connect) rpi_connect=1;;
    --private) public_console=0;;
    --read-only) agent_memory=0;;
    --chatgpt-callback=*)
      callback=${arg#*=}
      [[ $callback =~ ^https://chatgpt\.com/(connector_platform_oauth_redirect|connector/oauth/[A-Za-z0-9_-]{1,128})$ ]] || die 'Supply the exact supported callback shown by ChatGPT'
      chatgpt_args=(--chatgpt-callback "$callback");;
    *) die 'Usage: sudo bash install.sh [--client-handoff] [--rpi-connect] [--private] [--read-only] [--chatgpt-callback=URL]';;
  esac
done
set --
[[ $client_handoff == 0 ]] || public_console=0
[[ $EUID == 0 ]] || die 'Run with sudo bash install.sh'
[[ -t 0 && -t 1 ]] || die 'An interactive terminal is required'
[[ $(cat /proc/1/comm) == systemd ]] || die 'A systemd host is required'
source /etc/os-release
case "$ID:$VERSION_CODENAME" in debian:bookworm|debian:trixie|raspbian:bookworm|raspbian:trixie) ;; *) die 'Supported first-install systems: Debian/Raspberry Pi OS 12 or 13, 64-bit';; esac
arch=$(dpkg --print-architecture)
case "$arch" in amd64|arm64) ;; *) die 'Only amd64 and arm64 are supported';; esac
codename=$VERSION_CODENAME
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ -f "$src/EXPORT-MANIFEST.json" && -f "$src/app-home-connector.mjs" ]] || die 'Use a published community checkout, not the private source repository'
for p in /etc/nomade /opt/nomade /var/lib/nomade /var/backups/nomade /etc/systemd/system/nomade-home.service; do
  [[ ! -e "$p" && ! -L "$p" ]] || die "Existing NOMADE path: $p. No changes made."
done
! getent passwd nomade >/dev/null || die 'Existing nomade service user; do not overwrite an installation'
! getent group nomade >/dev/null || die 'Existing nomade service group; do not overwrite an installation'
[[ $(systemctl show -p LoadState --value nomade-home.service) == not-found ]] || die 'Existing NOMADE service'
# A dedicated fresh host avoids changing another database or existing network service.
if command -v mariadb >/dev/null; then
  die 'MariaDB already installed. Use the manual guide for an existing database host.'
fi
for x in app-home-connector.mjs package.json package-lock.json src packages ui scripts db deploy docs/guide; do
  [[ -e "$src/$x" && ! -L "$src/$x" ]] || die "Missing or linked product path: $x"
  [[ -z $(find "$src/$x" -type l -print -quit) ]] || die "Symbolic link in product path: $x"
done
printf 'NOMADE first installation (dedicated Debian host)\n'
printf 'Installs signed APT packages from Debian, NodeSource (if needed), and Tailscale.\n'
printf 'Connects this device to your chosen Tailscale account; HTTPS names are recorded in public certificate transparency logs.\n'
if [[ $public_console == 1 ]]; then
  printf 'At the end you will be asked whether NOMADE may be reachable from the Internet (Tailscale Funnel), so that your assistants and your browser need no VPN.\n'
  printf 'The owner console is then protected by your passkey and TOTP code. You can decline, or close it later with: sudo node /opt/nomade/current/scripts/nomade-public.mjs off\n'
else
  printf 'The owner console stays private on port 8443. No public Funnel will be enabled.\n'
fi
if [[ $rpi_connect == 1 ]]; then
  printf 'Raspberry Pi Connect remote shell mode. Keep this browser tab open throughout the installation.\n'
  if [[ $public_console == 0 ]]; then
    printf 'Connect provides the terminal only; join your own Tailscale network on the device used to browse NOMADE.\n'
  fi
fi
printf 'Continue? [y/N]\n'
read -r answer
[[ $answer == y || $answer == Y ]] || die 'Cancelled before changes'
work=$(mktemp -d /run/nomade-install.XXXXXX)
stage=prerequisites
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT
trap 'printf "\nInstallation stopped during %s. Do not delete existing data or run recovery blindly. See docs/guide/installation.md.\n" "$stage" >&2' ERR
# Do not update or remove the remote-shell transport during an interactive
# installation. Raspberry Pi documents that updating Connect ends the shell.
# BEGIN PACKAGE SAFETY HELPERS
apt_install() {
  local plan
  if [[ $rpi_connect == 1 ]]; then
    plan=$(LC_ALL=C apt-get -s install "$@") || return 1
    if grep -Eq '^(Inst|Remv|Conf) rpi-connect(-lite)?([ :]|$)' <<< "$plan"; then
      die 'Package transaction would change Raspberry Pi Connect. Update Connect separately via its official procedure, then retry.'
    fi
  fi
  apt-get install -y "$@"
}
# END PACKAGE SAFETY HELPERS
step 'System packages'
apt-get update
apt_install ca-certificates curl gnupg git tar openssl iproute2
fetch() { curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 "$1" -o "$2"; }
step 'Node.js and npm'
if ! /usr/bin/node -e 'process.exit([22,24].includes(+process.versions.node.split(".")[0])?0:1)' 2>/dev/null; then
  # Scoped signing key and signed package metadata; never pipe a network script to a root shell.
  [[ ! -e /etc/apt/sources.list.d/nomade-nodesource.list && ! -L /etc/apt/sources.list.d/nomade-nodesource.list && ! -e /usr/share/keyrings/nomade-nodesource.gpg && ! -L /usr/share/keyrings/nomade-nodesource.gpg ]] || die 'Existing NOMADE NodeSource APT configuration; inspect before retry'
  fetch https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key "$work/node.asc"
  gpg --batch --dearmor --output "$work/node.gpg" "$work/node.asc"
  install -m 0644 "$work/node.gpg" /usr/share/keyrings/nomade-nodesource.gpg
  printf 'deb [arch=%s signed-by=/usr/share/keyrings/nomade-nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main\n' "$arch" > /etc/apt/sources.list.d/nomade-nodesource.list
  chmod 0644 /etc/apt/sources.list.d/nomade-nodesource.list
  apt-get update
  apt_install nodejs
fi
/usr/bin/node -e 'if(![22,24].includes(+process.versions.node.split(".")[0]))process.exit(1)'
/usr/bin/npm --version
step 'Tailscale private network'
if ! command -v tailscale >/dev/null; then
  [[ ! -e /etc/apt/sources.list.d/nomade-tailscale.list && ! -L /etc/apt/sources.list.d/nomade-tailscale.list && ! -e /usr/share/keyrings/tailscale-archive-keyring.gpg && ! -L /usr/share/keyrings/tailscale-archive-keyring.gpg ]] || die 'Existing Tailscale APT configuration; inspect before retry'
  fetch "https://pkgs.tailscale.com/stable/debian/$codename.noarmor.gpg" "$work/ts.gpg"
  install -m 0644 "$work/ts.gpg" /usr/share/keyrings/tailscale-archive-keyring.gpg
  printf 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/debian %s main\n' "$codename" > /etc/apt/sources.list.d/nomade-tailscale.list
  chmod 0644 /etc/apt/sources.list.d/nomade-tailscale.list
  apt-get update
  apt_install tailscale
fi
# BEGIN NETWORK READINESS HELPERS
# Authorization success may precede DNS and certificate provisioning. Read the
# live daemon state, never infer readiness from a browser success page.
tailnet_state() {
  timeout 10 tailscale status --json 2>/dev/null | /usr/bin/node -e '
    let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{
      try {
        const j=JSON.parse(s), h=(j.Self?.DNSName||"").replace(/\.$/,"");
        const valid=/^[a-z0-9][a-z0-9.-]*\.ts\.net$/.test(h);
        const running=j.BackendState==="Running";
        const dns=running&&valid&&j.CurrentTailnet?.MagicDNSEnabled!==false;
        const cert=dns&&Array.isArray(j.CertDomains)&&j.CertDomains.includes(h);
        if(process.argv[1]==="running"&&running) return;
        if(process.argv[1]==="host"&&dns){console.log(h);return;}
        if(process.argv[1]==="certificate"&&cert){console.log(h);return;}
      }catch{}
      process.exitCode=1;
    })' "$1"
}
wait_tailnet() {
  local mode=$1 attempts=$2 result i
  for ((i=0;i<attempts;i++)); do
    if result=$(tailnet_state "$mode"); then printf '%s' "$result"; return 0; fi
    if ((i+1<attempts)); then sleep 2; fi
  done
  return 1
}
# END NETWORK READINESS HELPERS
stage=tailscale-authorization
systemctl enable --now tailscaled.service
existing_tailnet=0
if tailnet_state running; then existing_tailnet=1; fi
if [[ $existing_tailnet == 0 ]]; then
  printf '\nChoose your own Tailscale account before authorizing this server.\n'
  printf '  New account: open a fresh private browser session at https://login.tailscale.com/start\n'
  printf '  Existing account: open a fresh private browser session at https://login.tailscale.com/admin/machines\n'
  printf 'Finish signup if needed. Verify the intended account in Machines before proceeding.\n'
  printf 'Do NOT scan the authorization QR with a browser signed into another account.\n'
  printf 'Press Enter when your chosen tailnet exists and is selected, or q to cancel.\n'
  read -r account_ready
  [[ $account_ready != q && $account_ready != Q ]] || die 'Cancelled before database creation.'
  while ! tailnet_state running; do
    # Check daemon state even when the CLI exits nonzero after browser approval.
    printf 'Open the next authorization URL in the SAME browser session used above.\n'
    if ! tailscale up --qr; then
      if ! wait_tailnet running 5 >/dev/null; then
        printf 'Authorization not yet confirmed. If HTTP 400 mentions another account, close ALL private windows, open a new one, and complete signup/login at https://login.tailscale.com/start first.\n'
        printf 'Verify the chosen tailnet at https://login.tailscale.com/admin/machines. Then retry using the new authorization URL, not the previous QR.\n'
        printf 'Retry? [Y/n]\n'
        read -r retry
        [[ $retry != n && $retry != N ]] || die 'Cancelled before NOMADE database creation. Rerun the installer to resume.'
      fi
    fi
    if wait_tailnet running 15 >/dev/null; then break; fi
    printf 'Waiting for Tailscale approval. Keep this terminal open.\n'
  done
fi
# Never silently install against a previously enrolled tailnet.
# Ask only for an already-running connection, not after a fresh authorization.
if [[ $existing_tailnet == 1 ]]; then
  existing_host=$(wait_tailnet host 5) || existing_host='(DNS not ready yet)'
  printf 'This server is already enrolled in Tailscale: %s\n' "$existing_host"
  printf 'Check that this is YOUR intended private network at https://login.tailscale.com/admin/machines\n'
  printf 'Use this existing connection? [y/N]\n'
  read -r use_existing
  [[ $use_existing == y || $use_existing == Y ]] || die 'Stopped before database creation. On a fresh dedicated server, join your chosen tailnet and retry. Do not change a configured NOMADE server identity.'
fi
printf '[OK] Tailscale authorization confirmed. Continuing NOMADE automatically.\n'
stage=tailscale-dns-https
step 'Wait for private DNS and HTTPS permission'
printf 'If needed, enable MagicDNS and HTTPS Certificates at https://login.tailscale.com/admin/dns\n'
printf 'Leave this terminal open. NOMADE checks automatically; no new command is needed.\n'
until host=$(wait_tailnet certificate 30); do
  printf 'Still waiting for MagicDNS and certificate permission. Press Enter to keep checking or q to cancel safely.\n'
  read -r retry
  [[ $retry != q && $retry != Q ]] || die 'Cancelled before database creation; rerun to resume.'
done
printf '[OK] Private DNS and HTTPS permission confirmed: %s\n' "$host"
# Refuse to replace any existing Serve/Funnel configuration.
tailscale serve status --json > "$work/serve.json"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(j&&Object.keys(j).length)process.exit(1)' "$work/serve.json" || die 'Existing Tailscale Serve/Funnel configuration; use manual guide'
step 'Trusted HTTPS certificate'
printf 'Requesting the trusted certificate; NOMADE continues automatically when it is ready.\n'
while ! timeout 120 tailscale cert --cert-file "$work/tls.pem" --key-file "$work/tls.key" "$host"; do
  printf 'Certificate request failed. Check the Tailscale DNS page and network connection; press Enter to retry or q to cancel.\n'
  read -r retry
  [[ $retry != q && $retry != Q ]] || die 'Cancelled before database creation; rerun to resume.'
done
openssl x509 -in "$work/tls.pem" -noout -checkhost "$host" >/dev/null
# No database or NOMADE state has been created until after the network/certificate setup.
stage=database
step 'MariaDB local database'
apt_install mariadb-server mariadb-client
systemctl enable --now mariadb.service
[[ $(mariadb -NBe 'SELECT @@bind_address') == 127.0.0.1 ]] || die 'MariaDB must listen only on loopback (127.0.0.1)'
[[ $(mariadb -NBe 'SELECT @@port') == 3306 ]] || die 'MariaDB must use local port 3306'
[[ $(mariadb -NBe "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='nomade_home_connector'") == 0 ]] || die 'NOMADE database already exists'
[[ $(mariadb -NBe "SELECT COUNT(*) FROM mysql.user WHERE User='nomade_home_connector'") == 0 ]] || die 'NOMADE database user already exists'
stage=product
step 'Install NOMADE product'
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin nomade
install -d -m 0755 /opt/nomade/current /opt/nomade/current/docs
install -m 0644 "$src/get.sh" /opt/nomade/current/get.sh
if [[ -f $src/release-info.json ]]; then
  install -m 0644 "$src/release-info.json" /opt/nomade/current/release-info.json
fi
for x in app-home-connector.mjs package.json package-lock.json src packages ui scripts db deploy; do
  cp -a -- "$src/$x" /opt/nomade/current/
done
cp -a -- "$src/docs/guide" /opt/nomade/current/docs/
chown -R root:root /opt/nomade/current
chmod -R a+rX,go-w /opt/nomade/current
cd /opt/nomade/current
npm ci --omit=dev --ignore-scripts
# npm was invoked with a restrictive umask; allow the unprivileged service to read runtime dependencies.
chmod -R a+rX,go-w node_modules
install -d -m 0700 /etc/nomade
node scripts/nomade-init.mjs --config-dir /etc/nomade --origin "https://$host" --claude --antigravity "${chatgpt_args[@]}"
# Reuse the same migration list as the standard migration tool; use root's local
# Unix socket rather than placing an administrator password in shell arguments.
node --input-type=module <<'NODE'
import mariadb from 'mariadb';
import {readFile} from 'node:fs/promises';
import {HOME_MIGRATIONS} from './scripts/nomade-migrate.mjs';
const c=JSON.parse(await readFile('/etc/nomade/config.json','utf8'));
if(!/^[a-f0-9]{48}$/.test(c.dbPassword)) throw Error('Unexpected DB password format');
let db;
try {
  db=await mariadb.createConnection({socketPath:'/run/mysqld/mysqld.sock',user:'root',multipleStatements:true});
  await db.query('CREATE DATABASE nomade_home_connector');
  await db.query("CREATE USER 'nomade_home_connector'@'127.0.0.1' IDENTIFIED BY ?",[c.dbPassword]);
  await db.query("GRANT SELECT, INSERT, UPDATE, DELETE ON nomade_home_connector.* TO 'nomade_home_connector'@'127.0.0.1'");
  await db.query('USE nomade_home_connector');
  for(const m of HOME_MIGRATIONS) await db.query(await readFile('db/'+m+'.sql','utf8'));
} catch {
  console.error('Database provisioning failed; inspect MariaDB locally without exposing credentials.');
  process.exitCode=1;
} finally { if(db) await db.end(); }
NODE
stage=memory
step 'Empty Markdown vault and first generation'
install -d -m 0755 /var/lib/nomade
node scripts/nomade-init-vault.mjs --vault /var/lib/nomade/vault --config-dir /etc/nomade
install -d -m 0750 /etc/nomade/documentary /var/lib/nomade/generations
node scripts/nomade-publish-initial.mjs --vault /var/lib/nomade/vault --out /var/lib/nomade/generations --profile /etc/nomade/documentary/documentary.json
install -o root -g nomade -m 0640 "$work/tls.pem" /etc/nomade/tls.pem
install -o root -g nomade -m 0640 "$work/tls.key" /etc/nomade/tls.key
chown root:nomade /etc/nomade /etc/nomade/documentary /etc/nomade/config.json /etc/nomade/documentary/documentary.json
chmod 0750 /etc/nomade /etc/nomade/documentary
chmod 0640 /etc/nomade/config.json /etc/nomade/documentary/documentary.json
chown -R root:nomade /var/lib/nomade/generations
chmod -R g+rX,o-rwx /var/lib/nomade/generations
install -d -o nomade -g nomade -m 0700 /var/lib/nomade/index
if [[ $agent_memory == 1 ]]; then
  step 'Configure shared memory and publication'
  node scripts/nomade-enable-publication.mjs --native-agents
  install -m 0644 deploy/systemd/nomade-owner-runner.{service,timer} /etc/systemd/system/
fi
stage=service
step 'Start and verify NOMADE'
install -m 0644 deploy/systemd/nomade-home.service /etc/systemd/system/nomade-home.service
install -m 0644 deploy/systemd/nomade-update.socket 'deploy/systemd/nomade-update@.service' /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nomade-home.service
systemctl enable --now nomade-update.socket
ready=0
for i in $(seq 1 30); do
  if curl --noproxy '*' --silent --fail --max-time 3 --resolve "$host:8443:127.0.0.1" "https://$host:8443/admin" >/dev/null; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]] || die 'Private console health check failed; inspect systemctl status nomade-home.service'
# No TLS verification bypass, and the public listener must not expose /admin.
public_status=$(curl --noproxy '*' --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' --resolve "$host:18445:127.0.0.1" -H "Host: $host" "https://$host:18445/admin")
[[ $public_status == 404 ]] || die 'Public listener isolation check failed'
if [[ $agent_memory == 1 ]]; then
  systemctl start nomade-owner-runner.service
  systemctl enable --now nomade-owner-runner.timer
fi
stage=private-network
step 'Expose the console only to your private tailnet'
tailscale serve --bg --tcp=8443 tcp://127.0.0.1:8443
tailscale serve status
node scripts/nomade-check.mjs
public_ok=0
public_verified=0
if [[ $public_console == 1 ]]; then
  stage=public-access
  step 'Public access through Tailscale Funnel (optional)'
  public_rc=0
  node scripts/nomade-public.mjs on --config /etc/nomade/config.json || public_rc=$?
  case "$public_rc" in
    0) public_ok=1; public_verified=1;;
    4)
      public_ok=1
      printf 'Public access is ON but not yet verified from the Internet (DNS propagation can take up to 10 minutes).\n'
      printf 'NOMADE is exposed as soon as it answers. Check later with: node /opt/nomade/current/scripts/nomade-public-check.mjs %s\n' "$host";;
    2) printf 'Public access declined; existing network state was not changed. To enable it later: sudo node /opt/nomade/current/scripts/nomade-public.mjs on\n';;
    1) printf 'Public access could not be enabled. No new public mapping was verified; check the existing state with tailscale funnel status. Retry later with: sudo node /opt/nomade/current/scripts/nomade-public.mjs on\n';;
    *)
      printf '\nWARNING: public access failed AND the previous network state could not be verified. NOMADE may still be reachable from the Internet.\n' >&2
      printf 'Run: sudo node /opt/nomade/current/scripts/nomade-public.mjs off   then check: tailscale funnel status\n' >&2;;
  esac
fi
step 'Owner onboarding (private link, never share it)'
printf 'The NOMADE server is installed and verified locally.\n'
if [[ $agent_memory == 1 ]]; then
  printf 'One memory connection per assistant. Review permissions under Agents in the owner console. OAuth consent is requested by each assistant.\n'
else
  printf 'Read-only installation. OAuth consent is requested by each assistant.\n'
fi
if [[ ${#chatgpt_args[@]} == 0 ]]; then
  printf 'Before connecting from ChatGPT, enroll the client using the exact callback shown by ChatGPT and restart NOMADE. See docs/guide/connecter-une-ia.md.\n'
else
  printf 'The ChatGPT client is configured. The owner will be asked for consent on the first connection.\n'
fi
if [[ $client_handoff == 1 ]]; then
  node scripts/nomade-setup-link.mjs --client-handoff
  cleanup
  printf 'Keep this SSH window open while using NOMADE. Press Ctrl+C to disconnect the tunnel.\n'
  while sleep 3600; do :; done
else
  printf '\nOpen NOMADE from your own computer or phone, not from the SSH server.\n'
  if [[ $public_ok == 1 ]]; then
    if [[ $public_verified == 1 ]]; then
      printf 'Verified from the Internet. No VPN and no Tailscale app are needed. Open this address in any browser (no secret token):\n\n  https://%s\n\n' "$host"
    else
      printf 'Public access is on but not verified yet. Try this address in any browser in a few minutes (no secret token):\n\n  https://%s\n\n' "$host"
    fi
    if [[ $rpi_connect == 1 ]]; then
      printf 'Keep the Connect terminal tab open. Do not paste shell commands into the browser address bar.\n'
    fi
  else
    printf 'Recommended: install Tailscale on that device if needed: https://tailscale.com/download\n'
    printf 'Sign in to the SAME tailnet that you just authorized on this server.\n'
    printf 'Test this permanent private address in a new browser tab first (no secret token):\n\n  https://%s:8443/admin\n\n' "$host"
    if [[ $rpi_connect == 1 ]]; then
      printf 'Keep the Connect terminal tab open. Do not paste shell commands into the browser address bar.\n'
      printf 'Raspberry Pi Connect does not forward the NOMADE HTTPS port. Connect your browser device to the same tailnet.\n'
    else
      printf 'If you prefer SSH tunneling without a Tailscale client, see the alternative client launcher in the guide.\n'
    fi
  fi
  # BEGIN BROWSER ACCESS CHECK
  setup_access=()
  if [[ ${public_ok:-0} == 1 ]]; then setup_access=(--funnel); fi
  while true; do
    printf 'Can you open the NOMADE page on your browser device? [y=Yes / n=Not yet / q=Finish later]\n'
    read -r browser_ready
    case "$browser_ready" in
      y|Y) 
        if [[ $rpi_connect == 1 ]]; then
          node scripts/nomade-setup-link.mjs --rpi-connect "${setup_access[@]}"
        else
          node scripts/nomade-setup-link.mjs "${setup_access[@]}"
        fi
        break;;
      q|Q)
        printf 'Server installed; browser access not yet confirmed. No setup token has been generated by this step.\n'
        printf 'When access works, generate a link with: sudo node /opt/nomade/current/scripts/nomade-setup-link.mjs\n'
        break;;
      n|N)
        if [[ ${public_ok:-0} == 1 ]]; then
          printf '\nTroubleshooting public access (do not reinstall):\n'
          printf '1. The first activation of Funnel can take up to 10 minutes to reach public DNS. Wait, then retry https://%s\n' "$host"
          printf '2. Check the state: sudo node /opt/nomade/current/scripts/nomade-public.mjs status\n'
          printf '   and the public answers, from any machine: node /opt/nomade/current/scripts/nomade-public-check.mjs %s\n' "$host"
          printf '3. Make sure the browser device is not behind a filter that blocks .ts.net names.\n'
        else
          printf '\nTroubleshooting private access (do not reinstall):\n'
          printf '1. On the browser device, connect Tailscale to the intended tailnet. A browser login alone does not connect the device.\n'
          printf '2. Check that both devices are connected at https://login.tailscale.com/admin/machines\n'
          printf '3. If your tailnet has custom access rules, ask its administrator to permit ONLY authorized client devices/users to reach this server on TCP 8443.\n'
          printf '   Review rules at https://login.tailscale.com/admin/acls ; NOMADE never changes your tailnet policy.\n'
          printf '4. Retry https://%s:8443/admin in the browser. To open it to the Internet instead: sudo node /opt/nomade/current/scripts/nomade-public.mjs on\n' "$host"
        fi;;
      *) printf 'Please enter y, n or q.\n';;
    esac
  done
  # END BROWSER ACCESS CHECK
fi
