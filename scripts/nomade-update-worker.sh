#!/usr/bin/env bash
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

if ! IFS= read -r -t 3 -n 32 tag || [[ ! $tag =~ ^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]; then
  printf 'rejected\n'
  exit 0
fi
exec 9>/run/lock/nomade-update-request.lock
if ! flock -n 9; then
  printf 'busy\n'
  exit 0
fi

status_dir=/var/lib/nomade-updates
install -d -m 0755 "$status_dir"
record() {
  local file
  file=$(mktemp "$status_dir/.status.XXXXXX")
  printf '{"tag":"%s","state":"%s","at":"%s"}\n' "$tag" "$1" "$(date -u +%FT%TZ)" > "$file"
  chmod 0644 "$file"
  mv -T -- "$file" "$status_dir/status.json"
}
record running
trap 'rc=$?; if ((rc)); then record failed; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf 'accepted\n' || true
exec </dev/null 1>&2
latest=$(curl --fail --silent --show-error --max-time 12 \
  https://api.github.com/repos/nomade-project/NOMADE-Community/releases/latest |
  /usr/bin/node -e 'let s=""; process.stdin.on("data",c=>s+=c); process.stdin.on("end",()=>{const r=JSON.parse(s);if(r.draft||r.prerelease)process.exit(1);console.log(r.tag_name)})')
[[ $latest == "$tag" ]] || exit 1
/bin/bash /opt/nomade/current/get.sh --update "$tag"
record succeeded
