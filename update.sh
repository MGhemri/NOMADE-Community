#!/usr/bin/env bash
# Upgrade the managed Linux installation in place from a Community checkout.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

die() { printf 'NOMADE update: %s\n' "$*" >&2; exit 1; }
check=0
adopt=''
for arg in "$@"; do
  if [[ $arg == --check ]]; then check=1
  elif [[ $arg =~ ^--adopt-current=([a-f0-9]{64})$ ]]; then adopt=${BASH_REMATCH[1]}
  else die 'Usage: sudo bash update.sh [--check] [--adopt-current=SHA256]'
  fi
done
[[ $EUID == 0 ]] || die 'Run as root.'

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=/opt/nomade
current=$root/current
service=nomade-home.service
config=/etc/nomade/config.json
[[ -f $source_dir/EXPORT-MANIFEST.json ]] || die 'Use a Community release checkout.'
[[ -d $current && ! -L $current && -f $current/package.json && -f $config ]] || die 'Managed NOMADE installation not found.'
[[ $source_dir != "$root" && $source_dir != "$root/"* ]] || die 'Use a checkout outside /opt/nomade.'
exec 9>/run/lock/nomade-update.lock
flock -n 9 || die 'Another update is running.'
[[ $(systemctl show -p WorkingDirectory --value "$service") == "$current" ]] || die 'Unsupported systemd working directory.'
[[ $(systemctl show -p DropInPaths --value "$service") == '' ]] || die 'Review custom systemd overrides before upgrading.'
for unit in "$service" nomade-owner-runner.service nomade-backup.service; do
  installed=$(systemctl show -p FragmentPath --value "$unit")
  if [[ -n $installed ]]; then
    cmp -s "$installed" "$source_dir/deploy/systemd/$unit" || die "Review changes to $unit before upgrading."
  fi
done
systemctl is-active --quiet "$service" || die 'The current service must be healthy before upgrading.'
current_node=$(/usr/bin/node -p 'process.versions.node.split(".")[0]')
[[ $current_node == 22 || $current_node == 24 ]] || die 'Node.js 22 or 24 is required.'
diff -qr -- "$current/db" "$source_dir/db" >&2 || die 'Database migration files changed. Use a release-specific migration procedure.'

readarray -t metadata < <(/usr/bin/node --input-type=module - "$current" "$source_dir" "$config" <<'NODE'
import {existsSync, readFileSync} from 'node:fs';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const [installedDir, candidateDir, configPath] = process.argv.slice(2);
const installed = read(installedDir + '/package.json');
const candidate = read(candidateDir + '/package.json');
const config = read(configPath);
const provenance = directory => {
  const path = directory + '/release-info.json';
  if (!existsSync(path)) return null;
  const release = read(path);
  if (!/^v\d+\.\d+\.\d+$/.test(release.tag) || !/^[a-f0-9]{40}$/.test(release.commit)) throw Error('Invalid release metadata');
  return release;
};
const version = value => {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(value);
  if (!parts) throw Error('Unsupported version format');
  return [...parts.slice(1, 4).map(Number), parts[4] === undefined ? Infinity : Number(parts[4])];
};
if (installed.name !== candidate.name) throw Error('Package name changed');
const baseline = provenance(installedDir);
const release = provenance(candidateDir);
if (!release) throw Error('A published stable release is required. Use get.sh to fetch it.');
const previousVersion = baseline ? baseline.tag.slice(1) : installed.version;
const candidateVersion = release.tag.slice(1);
const before = version(previousVersion);
const after = version(candidateVersion);
const change = after.findIndex((part, i) => part !== before[i]);
if (change < 0 || after[change] < before[change]) throw Error('Select a newer Community release');
const url = new URL(config.origin);
const port = config.adminUi?.privatePort ?? 8443;
if (url.protocol !== 'https:' || !/^[a-z0-9.-]+$/i.test(url.hostname) ||
    !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Unsupported console address');
console.log([previousVersion, candidateVersion, url.hostname, port, baseline?.commit ?? '-', release.commit].join('\n'));
NODE
)
(("${#metadata[@]}" == 6)) || die 'Could not validate versions and console configuration.'
[[ $(git -C "$source_dir" rev-parse HEAD) == "${metadata[5]}" ]] || die 'Candidate commit does not match release metadata.'
host=${metadata[2]}
port=${metadata[3]}
code_paths=(app-home-connector.mjs package.json package-lock.json src packages ui scripts db deploy)
if [[ ${metadata[4]} != - ]]; then code_paths+=(get.sh); fi
matches_official_release() (
  baseline=$(mktemp -d)
  trap 'rm -rf -- "$baseline"' EXIT
  git clone --quiet --depth 1 --branch "v${metadata[0]}" \
    https://github.com/nomade-project/NOMADE-Community.git "$baseline" || exit 1
  if [[ ${metadata[4]} != - ]]; then
    [[ $(git -C "$baseline" rev-parse HEAD) == "${metadata[4]}" ]] || exit 1
  fi
  for item in "${code_paths[@]}"; do
    diff -qr --exclude=node_modules -- "$current/$item" "$baseline/$item" >&2 || exit 1
  done
)
fingerprint() {
  tar --sort=name --format=gnu --exclude=node_modules -C "$current" -cf - "${code_paths[@]}" | sha256sum | cut -d' ' -f1
}
if ! matches_official_release; then
  [[ ${metadata[4]} == - ]] || die 'Installed code differs from the recorded official release.'
  current_fingerprint=$(fingerprint)
  printf 'Legacy installation fingerprint: %s\n' "$current_fingerprint"
  [[ $adopt == "$current_fingerprint" ]] ||
    die 'Review the local differences, then run the one-time adoption with --adopt-current=<fingerprint>.'
  missing=0
  while IFS= read -r -d '' file; do
    if [[ ! -e "$source_dir/${file#./}" ]]; then
      printf 'Local runtime file absent from the candidate: %s\n' "$file" >&2
      missing=1
    fi
  done < <(cd "$current" && find ./src ./packages ./ui ./scripts -type d -name node_modules -prune -o -type f -print0)
  ((missing == 0)) || die 'Integrate the missing runtime files into the official release first.'
elif [[ -n $adopt ]]; then
  die 'This installation already matches its release. Remove --adopt-current.'
fi
health() {
  systemctl is-active --quiet "$service" &&
    curl --noproxy '*' --silent --fail --max-time 3 --resolve "$host:$port:127.0.0.1" "https://$host:$port/admin" >/dev/null &&
    [[ $(curl --noproxy '*' --silent --max-time 3 --output /dev/null --write-out '%{http_code}' \
      --resolve "$host:18445:127.0.0.1" -H "Host: $host" "https://$host:18445/admin") == 404 ]]
}
health || die 'The current private console did not respond.'
printf 'NOMADE %s → %s\n' "${metadata[0]}" "${metadata[1]}"
if ((check)); then printf 'Preflight OK. No update applied.\n'; exit 0; fi

stage=$(mktemp -d "$root/.update.XXXXXX")
previous=$stage/previous
candidate=$stage/candidate
timers=()
stop_attempted=0
installed_socket=0
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if ((status != 0)); then
    if ((installed_socket)); then
      systemctl disable --now nomade-update.socket
      rm -f -- /etc/systemd/system/nomade-update.socket '/etc/systemd/system/nomade-update@.service'
      systemctl daemon-reload
    fi
    if [[ -d $previous ]]; then
      if [[ -d $current ]]; then
        systemctl stop "$service"
        mv -- "$current" "$stage/failed" || { printf 'Restore manually from %s\n' "$previous" >&2; exit 1; }
      fi
      mv -- "$previous" "$current" || { printf 'Restore manually from %s\n' "$previous" >&2; exit 1; }
    fi
    if ((stop_attempted)); then
      systemctl start "$service" || printf 'Could not restart the previous service.\n' >&2
    fi
  fi
  for timer in "${timers[@]}"; do
    systemctl start "$timer" || { printf 'Could not restart %s.\n' "$timer" >&2; status=1; }
  done
  if ((status != 0)); then printf 'Update workspace: %s\n' "$stage" >&2; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

install -d -m 0755 "$candidate/docs"
for item in app-home-connector.mjs package.json package-lock.json src packages ui scripts db deploy; do
  cp -a -- "$source_dir/$item" "$candidate/"
done
cp -a -- "$source_dir/docs/guide" "$candidate/docs/"
install -m 0644 "$source_dir/get.sh" "$source_dir/release-info.json" "$candidate/"
(cd "$candidate" && npm ci --omit=dev --ignore-scripts)
chown -R root:root "$candidate"
chmod -R a+rX,go-w "$candidate"

for job in nomade-owner-runner nomade-backup; do
  if systemctl is-active --quiet "$job.timer"; then
    timers+=("$job.timer")
    systemctl stop "$job.timer"
  fi
  state=$(systemctl show -p ActiveState --value "$job.service")
  [[ $state == inactive || $state == failed || -z $state ]] || die "$job is still running. Retry after it finishes."
done

# The current updater only accepts identical migration files. Store a local
# backup before switching code, including the legacy installation's data.
stop_attempted=1
systemctl stop "$service"
install -d -m 0700 "$stage/backup"
tar -C / -cf "$stage/backup/nomade-state.tar" etc/nomade var/lib/nomade
mariadb-dump --single-transaction --routines --events --databases nomade_home_connector > "$stage/backup/nomade.sql"

if [[ -n $adopt ]]; then
  [[ $(fingerprint) == "$adopt" ]] || die 'The reviewed installation changed during preparation.'
fi

mv -- "$current" "$previous"
mv -- "$candidate" "$current"
systemctl start "$service"
for ((attempt=0; attempt<30; attempt++)); do
  if health; then
    if [[ $(systemctl show -p LoadState --value nomade-update.socket) == not-found ]]; then
      [[ ! -e /etc/systemd/system/nomade-update.socket && ! -e /etc/systemd/system/nomade-update@.service ]] || die 'Review existing updater units.'
      installed_socket=1
      install -m 0644 "$current/deploy/systemd/nomade-update.socket" "$current/deploy/systemd/nomade-update@.service" /etc/systemd/system/
      systemctl daemon-reload
      systemctl enable --now nomade-update.socket
    fi
    for timer in "${timers[@]}"; do systemctl start "$timer"; done
    timers=()
    printf 'Updated NOMADE to %s. Previous code: %s\n' "${metadata[1]}" "$previous"
    exit 0
  fi
  sleep 2
done
die 'Updated service did not pass the console check. Restoring the previous code.'
