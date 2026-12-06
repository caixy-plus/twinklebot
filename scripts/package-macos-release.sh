#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "macOS is required to sign and notarize the installers." >&2
  exit 1
fi

# The current directory is the source checkout being packaged.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# CI provides the Team API key as a GitHub secret. Local builds can use an
# existing .p8 file or an Xcode notarytool Keychain profile.
if [[ -n "${MAC_NOTARY_API_KEY:-}" ]]; then
  (umask 077; printf '%s\n' "$MAC_NOTARY_API_KEY" > "$stage/notary.p8")
  export APPLE_API_KEY="$stage/notary.p8"
  export APPLE_API_KEY_ID="${MAC_NOTARY_KEY_ID:-}"
  export APPLE_API_ISSUER="${MAC_NOTARY_ISSUER_ID:-}"
  unset MAC_NOTARY_API_KEY
fi

if [[ -r "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
  credentials=(--key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
elif [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
  credentials=(--keychain-profile "$APPLE_KEYCHAIN_PROFILE")
  if [[ -n "${APPLE_KEYCHAIN:-}" ]]; then
    credentials+=(--keychain "$APPLE_KEYCHAIN")
  fi
else
  echo "Configure the Apple notarization Team API key or a notarytool Keychain profile." >&2
  exit 1
fi

# electron-builder notarizes the signed app before creating the ZIP and signs
# the DMG with the same Developer ID while its signing keychain is available.
npm run electron:dist:mac -- "$@" \
  --config.directories.output="$stage/dist" \
  --config.forceCodeSigning=true --config.mac.notarize=true --config.dmg.sign=true

shopt -s nullglob
apps=("$stage"/dist/mac*/TwinkleBot.app)
images=("$stage"/dist/*.dmg)
archives=("$stage"/dist/*.zip)
if (( ${#apps[@]} == 0 || ${#images[@]} != ${#apps[@]} || ${#archives[@]} != ${#apps[@]} )); then
  echo "Expected a signed app, DMG and ZIP for each built architecture." >&2
  exit 1
fi

developer_id='anchor apple generic and certificate leaf[subject.OU] = "PU2Y2C2PT8" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
verify_signer() {
  local artifact=$1
  shift
  codesign --verify --strict "$@" "$artifact"
  codesign --display --extract-certificates="$stage/leaf" "$artifact" 2>/dev/null
  if [[ ! -f "$stage/release-signer" ]]; then
    cp "$stage/leaf0" "$stage/release-signer"
  elif ! cmp -s "$stage/release-signer" "$stage/leaf0"; then
    echo "Signing certificate differs between release artifacts: $(basename "$artifact")" >&2
    exit 1
  fi
}

for app in "${apps[@]}"; do
  verify_signer "$app" --deep -R="$developer_id and identifier \"com.twinklebot.desktop\""
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=4 "$app"
done

for image in "${images[@]}"; do
  verify_signer "$image" -R="$developer_id"
  xcrun notarytool submit "$image" "${credentials[@]}" --wait --timeout 60m \
    --output-format json > "$stage/notarization.json"
  status=$(plutil -extract status raw "$stage/notarization.json")
  if [[ "$status" != Accepted ]]; then
    submission=$(plutil -extract id raw "$stage/notarization.json")
    echo "Apple notarization status: $status ($submission)" >&2
    exit 1
  fi
  xcrun stapler staple "$image"
  xcrun stapler validate "$image"
  codesign --verify --strict -R="$developer_id" "$image"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$image"
done

# Only copy release assets once every architecture has passed the checks.
out="${TWINKLEBOT_MAC_RELEASE_DIR:-dist}"
mkdir -p "$out"
mv "${images[@]}" "${archives[@]}" "$out/"
