#!/bin/sh
set -eu
directory=${1:?Pass the transferred immutable observation bundle directory}
case "$directory" in
  /root/lawcast/_workspace/notification-policy-shadow/*) ;;
  *) echo 'Unexpected observation directory' >&2; exit 1 ;;
esac
test "$(id -u)" = 0
test ! -L "$directory"
cd "$directory"
sha256sum -c SHA256SUMS
if docker inspect lawcast-notification-shadow >/dev/null 2>&1; then
  echo 'An observer already exists; preserve its evidence and inspect it first' >&2
  exit 1
fi
image=$(docker inspect --format '{{.Image}}' lawcast-backend)
pid=$(docker inspect --format '{{.State.Pid}}' lawcast-backend)
mapping=$(python3 - "$pid" <<'PY'
import sys
from pathlib import Path
pid = int(sys.argv[1])
result = []
for kind, inside in [('uid', 1001), ('gid', 65533)]:
    for line in Path(f'/proc/{pid}/{kind}_map').read_text().splitlines():
        start, outside, length = map(int, line.split())
        if start <= inside < start + length:
            result.append(str(outside + inside - start))
            break
    else:
        raise SystemExit('Container identity is outside its user namespace mapping')
print(':'.join(result))
PY
)
fingerprint=$(sha256sum observer.cjs | cut -d ' ' -f 1)
if test -e evidence; then
  test -d evidence
  test ! -L evidence
  python3 - "$directory/evidence/evidence.sqlite" "$fingerprint" <<'PY'
import sqlite3
import sys
connection = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
try:
    actual = connection.execute("SELECT value FROM metadata WHERE key='fingerprint'").fetchone()
    assert actual and actual[0] == sys.argv[2], 'Resume candidate fingerprint differs'
finally:
    connection.close()
PY
else
  mkdir -m 700 evidence
fi
chown "$mapping" evidence
chmod 700 evidence
chmod 0555 "$directory"
chmod 0444 observer.cjs
docker run --detach --name lawcast-notification-shadow \
  --label "lawcast.shadow.artifact=$fingerprint" \
  --restart unless-stopped --read-only --network none \
  --user 1001:65533 --cpus 0.25 --memory 384m --memory-swap 384m \
  --pids-limit 64 --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m \
  --log-driver json-file --log-opt max-size=5m --log-opt max-file=3 \
  --mount type=volume,src=lawcast_lawcast_db,dst=/source,readonly \
  --mount "type=bind,src=$directory,dst=/observer,readonly" \
  --mount "type=bind,src=$directory/evidence,dst=/evidence" \
  --health-start-period 15m --health-interval 60s --health-timeout 5s --health-retries 3 \
  --health-cmd 'node -e '\''const r=JSON.parse(require("node:fs").readFileSync("/evidence/report.json","utf8"));if(r.observerError||r.latestCycle?.error||Date.now()-Date.parse(r.latestCycle?.at)>300000||r.cursor!==r.latestCycle?.high_water)process.exit(1)'\''' \
  --entrypoint node "$image" /observer/observer.cjs /source/lawcast.db /evidence watch
printf '%s\n' "$directory" > location.txt
docker inspect --format '{{.Id}} {{.Image}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}' lawcast-notification-shadow
