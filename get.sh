#!/usr/bin/env bash
# NOMADE short bootstrap / Amorçage court de NOMADE.
#   sudo bash -c "$(curl -fsSL <raw URL of this file>)" nomade [<tag-or-commit>] [--check]
# Fetches one pinned, shallow checkout of the official repository and hands over to
# install.sh unchanged. --check does everything except the installation itself.
# Read it before running it as root: it is short on purpose.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

REPO='https://github.com/nomade-project/NOMADE-Community.git'
RELEASES='https://github.com/nomade-project/NOMADE-Community/releases'
DEST='/usr/local/src/NOMADE-Community'
MARKER='.nomade-get'

fr=0
case "${LANG:-}" in fr*) fr=1;; esac
say() { if ((fr)); then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
die() { printf '\nNOMADE: %s\n' "$*" >&2; exit 1; }

ref=''
check=0
update=0
adopt=''
extra=()
for arg in "$@"; do
  if [[ $arg == --check ]]; then check=1
  elif [[ $arg == --update ]]; then update=1
  elif [[ $arg =~ ^--adopt-current=([a-f0-9]{64})$ ]]; then adopt=${BASH_REMATCH[1]}
  elif [[ $arg == --private ]]; then extra+=(--private)
  elif [[ $arg =~ ^[0-9a-f]{40}$ || $arg =~ ^v[0-9][0-9A-Za-z._-]{0,40}$ ]]; then ref=$arg
  else die "Usage: sudo bash -c \"\$(curl -fsSL <URL>)\" nomade [<tag v1.2.3 | 40-hex commit>] [--check] [--private | --update]"
  fi
done
if ((!update)) && [[ -d /opt/nomade/current && -f /etc/nomade/config.json ]] &&
   [[ $(systemctl show -p WorkingDirectory --value nomade-home.service) == /opt/nomade/current ]]; then
  update=1
fi
if ((update)) && (("${#extra[@]}")); then die '--update cannot change network settings.'; fi
[[ -z $adopt || $update == 1 ]] || die '--adopt-current applies only to existing installations.'
if [[ -z $ref ]]; then
  latest=$(curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --max-time 20 --output /dev/null --write-out '%{url_effective}' "$RELEASES/latest")
  [[ $latest =~ ^https://github\.com/nomade-project/NOMADE-Community/releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+)$ ]] ||
    die 'Could not identify the latest stable NOMADE Community release.'
  ref=${BASH_REMATCH[1]}
fi
[[ $ref =~ ^[0-9a-f]{40}$ || $ref =~ ^v[0-9][0-9A-Za-z._-]{0,40}$ ]] || die 'This script has no release reference yet; pass a tag or a full commit hash.'

problems=0
problem() { # fatal in a real run, a warning with --check
  if ((check)); then printf 'NOMADE check: %s\n' "$*" >&2; problems=1; else die "$*"; fi
}

[[ $EUID == 0 ]] || problem 'Run as an administrator: sudo bash -c "$(curl -fsSL <URL>)" nomade'
if ((!update)); then [[ -t 0 && -t 1 ]] || problem 'An interactive terminal is required (do not pipe this script into bash).'; fi
[[ $(cat /proc/1/comm 2>/dev/null) == systemd ]] || problem 'A systemd host is required.'
if [[ -r /etc/os-release ]]; then
  . /etc/os-release
  case "${ID:-}:${VERSION_CODENAME:-}" in
    debian:bookworm|debian:trixie|raspbian:bookworm|raspbian:trixie) ;;
    *) problem 'Supported systems: Debian or Raspberry Pi OS 12/13, 64-bit, on a dedicated machine.';;
  esac
else
  problem 'Unknown operating system.'
fi
command -v apt-get >/dev/null || problem 'apt-get is required.'

flag=("${extra[@]}")
if grep -qa 'Raspberry Pi' /proc/device-tree/model 2>/dev/null && command -v rpi-connect >/dev/null; then
  flag+=(--rpi-connect)
fi

say "NOMADE - installation. Vous aurez besoin de 3 choses, une seule fois (l'installateur affiche chaque lien au bon moment) :" \
    "NOMADE - installation. You will need 3 things, once (the installer shows each link at the right moment):"
say "  1. Un compte Tailscale gratuit (connexion Google, Microsoft ou Apple) : https://login.tailscale.com/start" \
    "  1. A free Tailscale account (Google, Microsoft or Apple sign-in): https://login.tailscale.com/start"
say "  2. Activer 'HTTPS Certificates' (un clic) : https://login.tailscale.com/admin/dns" \
    "  2. Turn on 'HTTPS Certificates' (one click): https://login.tailscale.com/admin/dns"
say "  3. Autoriser 'Funnel' (un clic, lien affiché par l'installateur) : l'adresse publique ouvre NOMADE sans application Tailscale" \
    "  3. Allow 'Funnel' (one click, link shown by the installer): the public address opens NOMADE with no Tailscale app"
printf '\n'

if ! command -v git >/dev/null; then
  if ((check)); then problem 'git is missing (it would be installed).'
  else apt-get update && apt-get install -y git ca-certificates; fi
fi

if ((!update)) && [[ -e $DEST || -L $DEST ]]; then
  [[ -d $DEST && ! -L $DEST && -f $DEST/$MARKER ]] || die "$DEST already exists and was not created by this script. Nothing was changed."
fi
parent=$(dirname "$DEST")
mkdir -p "$parent"
work=$(mktemp -d "$parent/.nomade-get.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

say "Téléchargement de la version $ref ..." "Downloading version $ref ..."
git -C "$work" init -q
git -C "$work" remote add origin "$REPO"
git -C "$work" fetch -q --depth 1 origin "$ref" || die "Could not download $ref from the official repository."
git -C "$work" checkout -q --detach FETCH_HEAD
sha=$(git -C "$work" rev-parse HEAD)
if [[ $ref =~ ^[0-9a-f]{40}$ && $sha != "$ref" ]]; then die 'Downloaded commit does not match the requested hash.'; fi
for f in install.sh EXPORT-MANIFEST.json app-home-connector.mjs; do
  [[ -f $work/$f ]] || die "Missing $f: this is not a NOMADE community checkout."
done
if [[ $ref =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  if [[ $ref != v1.0.0 ]]; then
    manifest=$(curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --max-time 20 "$RELEASES/download/$ref/nomade-release.json")
    [[ $manifest == "{\"tag\":\"$ref\",\"commit\":\"$sha\"}" ]] ||
      die 'The downloaded commit does not match the published release manifest.'
  fi
  printf '{"tag":"%s","commit":"%s"}\n' "$ref" "$sha" > "$work/release-info.json"
fi
if ((update)); then
  [[ -f $work/update.sh ]] || die 'This release does not support in-place updates.'
  bash -n "$work/update.sh" || die 'update.sh failed its syntax check.'
  if ((problems)); then exit 1; fi
  args=()
  if ((check)); then args+=(--check); fi
  if [[ -n $adopt ]]; then args+=("--adopt-current=$adopt"); fi
  bash "$work/update.sh" "${args[@]}"
  exit
fi
bash -n "$work/install.sh" || die 'install.sh failed its syntax check.'
: > "$work/$MARKER"
rm -rf -- "$DEST"
mv -- "$work" "$DEST"
trap - EXIT
printf 'NOMADE %s (commit %s)\n' "$ref" "$sha"

if ((check)); then
  printf '\nWould run: cd %s && bash install.sh %s\n' "$DEST" "${flag[*]:-}"
  if ((problems)); then printf 'Check finished WITH PROBLEMS (above). Nothing was installed.\n'; exit 1; fi
  printf 'Check OK. Nothing was installed.\n'
  exit 0
fi
cd "$DEST"
exec bash install.sh "${flag[@]}"
