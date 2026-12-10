#!/usr/bin/env bash
# Bundle the deploy checkout so the image can clone it to /opt/factory-source.
# A shallow checkout's bundle header claims a complete history, and
# `git bundle verify` agrees, but each commit still names parents that were
# not packed. Cloning that bundle fails with "Could not read" / "Failed to
# traverse parents". Fetch the missing history first, then clone the bundle
# once here so the image build is not the first place that failure appears.
set -euo pipefail
if [[ $# -ne 2 ]]; then
  echo 'Usage: scripts/factory-source-bundle.sh <repository> <bundle>' >&2
  exit 2
fi
root="$1"
bundle="$2"
if [[ "$(git -C "$root" rev-parse --is-shallow-repository)" == true ]]; then
  if ! git -C "$root" remote get-url origin >/dev/null 2>&1; then
    echo 'The deploy checkout is shallow and has no origin remote. Fetch full history before deploying so the Factory source bundle contains parent commits.' >&2
    exit 1
  fi
  echo 'Fetching complete history and tags so the Factory source bundle can be cloned.'
  git -C "$root" fetch --unshallow --tags origin
fi
if [[ "$(git -C "$root" rev-parse --is-shallow-repository)" == true ]]; then
  echo 'The deploy checkout is still shallow. The Factory source bundle would omit parent commits and the image clone would fail.' >&2
  exit 1
fi
mkdir -p "$(dirname "$bundle")"
rm -f "$bundle"
git -C "$root" bundle create "$bundle" HEAD --branches --tags
probe="$(mktemp -d)"
trap 'rm -rf "$probe"' EXIT
if ! git clone --quiet "$bundle" "$probe/source"; then
  rm -f "$bundle"
  echo 'The Factory source bundle cannot be cloned. The image build would fail while reading missing parent commits.' >&2
  exit 1
fi
expected="$(git -C "$root" rev-parse HEAD)"
actual="$(git -C "$probe/source" rev-parse HEAD)"
if [[ "$actual" != "$expected" ]]; then
  rm -f "$bundle"
  echo "The Factory source bundle HEAD is $actual, not the deploy commit $expected." >&2
  exit 1
fi
