#!/bin/sh
set -eu
directory=${1:?Pass the new immutable bundle directory}
previous=${2:?Pass the exact previous bundle SHA256}
name=lawcast-notification-shadow
old_directory=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/observer"}}{{.Source}}{{end}}{{end}}' "$name")
old_fingerprint=$(docker inspect --format '{{index .Config.Labels "lawcast.shadow.artifact"}}' "$name")
test "$previous" = "$old_fingerprint"
test "$(id -u)" = 0
python3 - "$directory" "$old_directory" "$previous" <<'PY'
import hashlib
import json
import re
import sys
from pathlib import Path
new, old = map(Path, sys.argv[1:3])
for path in (new, old):
    assert re.fullmatch(r'/root/lawcast/_workspace/notification-policy-shadow/\d{8}T\d{6}Z', str(path)), 'Unexpected bundle directory'
    assert path.resolve() == path and path.is_dir(), 'Bundle must be a real directory'
assert new != old and not (new / 'evidence').exists(), 'Use a fresh evidence directory'
assert hashlib.sha256((old / 'observer.cjs').read_bytes()).hexdigest() == sys.argv[3], 'Previous bundle changed'
a, b = (json.loads((path / 'manifest.json').read_text()) for path in (old, new))
assert b['bundleSha256'] == hashlib.sha256((new / 'observer.cjs').read_bytes()).hexdigest(), 'New manifest differs'
for source in ('src/modules/notification/change-notification-policy.ts', 'src/utils/consultation-kind.ts'):
    assert a['sourceHashes'][source] == b['sourceHashes'][source], 'Policy/helper changed: start a new cohort'
PY
cd "$directory"
sha256sum -c SHA256SUMS
chmod 0555 "$directory"
chmod 0444 observer.cjs
image=$(docker inspect --format '{{.Image}}' "$name")
archive="$name-previous-$(basename "$directory")"
if docker inspect "$archive" >/dev/null 2>&1; then
  echo 'Previous-container archive already exists' >&2
  exit 1
fi
new_fingerprint=$(sha256sum observer.cjs | cut -d ' ' -f 1)
rollback() {
  result=$?
  trap - EXIT HUP INT TERM
  if docker inspect "$archive" >/dev/null 2>&1; then
    if docker inspect "$name" >/dev/null 2>&1; then
      actual=$(docker inspect --format '{{index .Config.Labels "lawcast.shadow.artifact"}}' "$name")
      if test "$actual" != "$new_fingerprint"; then
        echo 'Unexpected replacement identity; inspect manually' >&2
        exit 1
      fi
      docker stop "$name"
      docker rename "$name" "$name-failed-$(basename "$directory")"
    fi
    docker rename "$archive" "$name"
  fi
  docker start "$name"
  exit "$result"
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
docker stop --time 60 "$name"
python3 - "$old_directory/evidence" "$directory/evidence" <<'PY'
import os
import sqlite3
import sys
from pathlib import Path
old, new = map(Path, sys.argv[1:])
new.mkdir(mode=0o700)
source = sqlite3.connect('file:' + str(old / 'evidence.sqlite') + '?mode=ro', uri=True)
target = sqlite3.connect(new / 'evidence.sqlite')
try:
    source.backup(target)
finally:
    target.close()
    source.close()
for path, owner in ((new, old.stat()), (new / 'evidence.sqlite', (old / 'evidence.sqlite').stat())):
    os.chown(path, owner.st_uid, owner.st_gid)
os.chmod(new / 'evidence.sqlite', 0o600)
PY
docker run --rm --read-only --network none --user 1001:65533 \
  --cpus 0.25 --memory 384m --memory-swap 384m --pids-limit 64 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m \
  --mount type=volume,src=lawcast_lawcast_db,dst=/source,readonly \
  --mount "type=bind,src=$directory,dst=/observer,readonly" \
  --mount "type=bind,src=$directory/evidence,dst=/evidence" \
  --entrypoint node "$image" /observer/observer.cjs /source/lawcast.db /evidence upgrade "$previous"
docker rename "$name" "$archive"
sh ./install.sh "$directory"
for attempt in $(seq 1 30); do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$name")
  if test "$health" = healthy; then
    trap - EXIT HUP INT TERM
    printf 'UPGRADED %s\nROLLBACK_CONTAINER %s\n' "$new_fingerprint" "$archive"
    exit 0
  fi
  sleep 10
done
echo 'Replacement observer did not become healthy' >&2
exit 1
