#!/bin/sh
# Exercise the packaged PR command without a GitHub account or a shared session.
set -eu
entry=$(realpath "$1")
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/home"
git init -q "$root/project"
cd "$root/project"

cat > "$root/bin/gh" <<'SH'
#!/bin/sh
case "$1/$2" in
  pr/checkout) exit 0 ;;
  pr/view) printf '{"isCrossRepository":false,"body":"%s"}\n' "$LINK" ;;
  *) exit 1 ;;
esac
SH
cat > "$root/bin/lingcode" <<'SH'
#!/bin/sh
if [ "$1" = import ]; then
  echo "$2" > "$OUT.import"
  echo "Imported session: ses_example"
else
  echo "$*" > "$OUT.args"
fi
SH
chmod +x "$root/bin/gh" "$root/bin/lingcode"

for kind in empty share s; do
  link=""
  if [ "$kind" != empty ]; then link="https://opncd.ai/$kind/example-id"; fi
  env -i PATH="$root/bin:/usr/bin:/bin" HOME="$root/home" USER=test TERM=dumb \
    LINGCODE_SKIP_LOGIN_CHECK=1 OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 \
    OPENCODE_DISABLE_DEFAULT_PLUGINS=1 OPENCODE_DISABLE_EXTERNAL_FEATURES=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 \
    LINK="$link" OUT="$root/$kind" "$entry" pr 7 --pure
  test -f "$root/$kind.args"
  if [ "$kind" = empty ]; then
    test ! -e "$root/$kind.import"
    test -z "$(cat "$root/$kind.args")"
  else
    test "$(cat "$root/$kind.args")" = "-s ses_example"
    test "$(cat "$root/$kind.import")" = "https://opncd.ai/share/example-id"
  fi
  echo "PR launch verified for $kind"
done
