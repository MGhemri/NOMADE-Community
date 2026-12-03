#!/usr/bin/env bash
set -Eeuo pipefail

repo=nomade-project/NOMADE-Community
[[ ${GITHUB_REPOSITORY:-} == "$repo" && ${GITHUB_REF:-} == refs/heads/main ]]
[[ ${GITHUB_SHA:-} =~ ^[a-f0-9]{40}$ && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ -n ${GH_TOKEN:-} ]] || { echo 'Configure NOMADE_RELEASE_TOKEN for an authorized repository account.' >&2; exit 1; }
case "$(gh api user --jq .login)" in
  MGhemri|neo-rakk) ;;
  *) echo 'NOMADE_RELEASE_TOKEN must belong to MGhemri or neo-rakk.' >&2; exit 1 ;;
esac

latest_main=$(gh api "repos/$repo/git/ref/heads/main" --jq .object.sha)
if [[ $latest_main != "$GITHUB_SHA" ]]; then
  echo 'A newer main candidate will be handled by its own CI run.'
  exit 0
fi
latest=$(gh api "repos/$repo/releases/latest" --jq .tag_name)
[[ $latest =~ ^v([0-9]{1,8})\.([0-9]{1,8})\.([0-9]{1,8})$ ]]
major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
previous=$(gh api "repos/$repo/commits/$latest" --jq .sha)
if [[ $previous == "$GITHUB_SHA" ]]; then
  echo "$latest already publishes this commit."
  exit 0
fi
tag="v$major.$minor.$((10#$patch + 1))"
existing=$(gh api "repos/$repo/git/matching-refs/tags/$tag" --jq ".[] | select(.ref == \"refs/tags/$tag\") | .object.sha")
[[ -z $existing || $existing == "$GITHUB_SHA" ]] || { echo "$tag is assigned to a different commit." >&2; exit 1; }

dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
git archive --format=tar.gz --prefix="NOMADE-Community-$tag/" -o "$dir/NOMADE-Community-$tag.tar.gz" "$GITHUB_SHA"
(
  cd "$dir"
  sha256sum "NOMADE-Community-$tag.tar.gz" > SHA256SUMS
)
printf '{"tag":"%s","commit":"%s"}\n' "$tag" "$GITHUB_SHA" > "$dir/nomade-release.json"
gh release create "$tag" "$dir/NOMADE-Community-$tag.tar.gz" "$dir/SHA256SUMS" "$dir/nomade-release.json" get.sh \
  --repo "$repo" --target "$GITHUB_SHA" --latest --generate-notes --notes-start-tag "$latest"
