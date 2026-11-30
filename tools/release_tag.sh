#!/usr/bin/env bash
# The release API accepts a pre-existing tag regardless of --target. Reserve the name
# without force, then read it back from origin (including annotated tag peeling).
set -euo pipefail
ref="refs/tags/${1:?tag required}"
sha=${2:?tested SHA required}
git check-ref-format "$ref"
[[ $(git rev-parse HEAD) == "$sha" ]]
lookup() { git ls-remote origin "$ref" "$ref^{}"; }
refs=$(lookup)
if [[ -z "$refs" ]]; then
  git push origin "$sha:$ref"
  refs=$(lookup)
fi
actual=$(awk -v ref="$ref" '$2 == ref { tag=$1 } $2 == ref "^{}" { peeled=$1 } END { print peeled ? peeled : tag }' <<< "$refs")
if [[ "$actual" != "$sha" ]]; then
  echo "$ref does not point at tested SHA $sha (origin: $actual)" >&2
  exit 1
fi
