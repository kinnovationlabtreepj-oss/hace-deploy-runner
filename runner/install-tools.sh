#!/usr/bin/env bash
set -euo pipefail
root="$RUNNER_TEMP/hace-i3-5"
[[ "$#" == 1 ]]
mkdir -p "$root/bin" "$root/home"
stage=$(mktemp -d "$RUNNER_TEMP/hace-download.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

install_archive() {
  local url="$1" expected="$2" member="$3" executable="$4" digest
  curl -q --proto '=https' --tlsv1.2 --max-time 90 --max-filesize 134217728 \
    --fail --silent --show-error "$url" --output "$stage/tool.tgz"
  digest=$(openssl dgst -sha512 -binary "$stage/tool.tgz" | openssl base64 -A)
  [[ "$digest" == "$expected" ]]
  tar -xzf "$stage/tool.tgz" -C "$stage" "$member"
  install -m755 "$stage/$member" "$root/bin/$executable"
}

case "$1" in
  deno)
    install_archive \
      https://registry.npmjs.org/@deno/linux-x64-glibc/-/linux-x64-glibc-2.9.6.tgz \
      '3md4TKLCuzsLDmfOoC5KN7NAZaxSVkMgm64vg6foD00JBADCpYS2/5QqXfzgnP5ZQz3iLP9vBQJtEgc116OAoQ==' \
      package/deno deno
    version=$("$root/bin/deno" --version)
    [[ "$version" == 'deno 2.9.6 '* ]]
    printf '%s\n' "$root/bin" >> "$GITHUB_PATH"
    ;;
  supabase)
    install_archive \
      https://registry.npmjs.org/@supabase/cli-linux-x64/-/cli-linux-x64-3.4.0.tgz \
      'NFfuyWBEn7Dugfk2nRSA+EwiaXM5YaKJ9OGXagOD/1hxFhh2ottUjXAHJ6ISdTYEJ7PFTrSgkq1RmUEmNX8ZeQ==' \
      package/bin/supabase supabase
    version=$(env -i SUPABASE_HOME="$root/home" "$root/bin/supabase" --version)
    [[ "$version" == 3.4.0 ]]
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
      printf 'cli_version=%s\n' "$version" >> "$GITHUB_OUTPUT"
    fi
    ;;
  *) exit 1 ;;
esac
