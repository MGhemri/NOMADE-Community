#!/usr/bin/env bash
# Upgrade the managed Linux installation in place from a Community checkout.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

die() { printf 'NOMADE update: %s\n' "$*" >&2; exit 1; }
check=0
if [[ ${1:-} == --check ]]; then check=1; shift; fi
(($# == 0)) || die 'Usage: sudo bash update.sh [--check]'
[[ $EUID == 0 ]] || die 'Run as root.'

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=/opt/nomade
current=$root/current
service=nomade-home.service
config=/etc/nomade/config.json
[[ -f $source_dir/EXPORT-MANIFEST.json ]] || die 'Use a Community release checkout.'
[[ -d $current && ! -L $current && -f $current/package.json && -f $config ]] || die 'Managed NOMADE installation not found.'
[[ $source_dir != "$root" && $source_dir != "$root/"* ]] || die 'Use a checkout outside /opt/nomade.'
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

readarray -t metadata < <(/usr/bin/node --input-type=module - "$current/package.json" "$source_dir/package.json" "$config" <<'NODE'
import {readFileSync} from 'node:fs';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const [installed, candidate, config] = process.argv.slice(2).map(read);
const version = value => {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(value);
  if (!parts) throw Error('Unsupported version format');
  return [...parts.slice(1, 4).map(Number), parts[4] === undefined ? Infinity : Number(parts[4])];
};
if (installed.name !== candidate.name) throw Error('Package name changed');
const before = version(installed.version);
const after = version(candidate.version);
const change = after.findIndex((part, i) => part !== before[i]);
if (change < 0 || after[change] < before[change]) throw Error('Select a newer Community release');
const url = new URL(config.origin);
const port = config.adminUi?.privatePort ?? 8443;
if (url.protocol !== 'https:' || !/^[a-z0-9.-]+$/i.test(url.hostname) ||
    !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Unsupported console address');
console.log([installed.version, candidate.version, url.hostname, port].join('\n'));
NODE
)
(("${#metadata[@]}" == 4)) || die 'Could not validate versions and console configuration.'
host=${metadata[2]}
port=${metadata[3]}
matches_official_release() (
  baseline=$(mktemp -d)
  trap 'rm -rf -- "$baseline"' EXIT
  git clone --quiet --depth 1 --branch "v${metadata[0]}" \
    https://github.com/nomade-project/NOMADE-Community.git "$baseline" || exit 1
  for item in app-home-connector.mjs package.json package-lock.json src packages ui scripts db deploy; do
    diff -qr --exclude=node_modules -- "$current/$item" "$baseline/$item" >&2 || exit 1
  done
)
matches_official_release || die 'Installed code differs from its official release. Review the differences before upgrading.'
health() {
  systemctl is-active --quiet "$service" &&
    curl --noproxy '*' --silent --fail --max-time 3 --resolve "$host:$port:127.0.0.1" "https://$host:$port/admin" >/dev/null &&
    [[ $(curl --noproxy '*' --silent --max-time 3 --output /dev/null --write-out '%{http_code}' \
      --resolve "$host:18445:127.0.0.1" -H "Host: $host" "https://$host:18445/admin") == 404 ]]
}
health || die 'The current private console did not respond.'
printf 'NOMADE %s → %s\n' "${metadata[0]}" "${metadata[1]}"
if ((check)); then printf 'Preflight OK. No update applied.\n'; exit 0; fi

exec 9>/run/lock/nomade-update.lock
flock -n 9 || die 'Another update is running.'
# The preflight preceded the lock so a second updater could have completed meanwhile.
[[ $(/usr/bin/node -p 'require(process.argv[1]).version' "$current/package.json") == "${metadata[0]}" ]] ||
  die 'The installed version changed during preflight.'
stage=$(mktemp -d "$root/.update.XXXXXX")
previous=$stage/previous
candidate=$stage/candidate
timers=()
stop_attempted=0
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if ((status != 0)); then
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

stop_attempted=1
systemctl stop "$service"
mv -- "$current" "$previous"
mv -- "$candidate" "$current"
systemctl start "$service"
for ((attempt=0; attempt<30; attempt++)); do
  if health; then
    printf 'Updated NOMADE to %s. Previous code: %s\n' "${metadata[1]}" "$previous"
    exit 0
  fi
  sleep 2
done
die 'Updated service did not pass the console check. Restoring the previous code.'
