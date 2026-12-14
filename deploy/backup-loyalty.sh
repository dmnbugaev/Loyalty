#!/usr/bin/env bash
# Loyalty PostgreSQL backup (vapeserver): pg_dump via the compose container,
# local rotation (14 daily + 8 weekly) and an optional offsite rsync.
# Installed as /usr/local/bin/backup-loyalty.sh, driven by
# loyalty-backup.timer (daily 03:30). Output goes to journald.
#
# Overridable via environment (defaults fit the standard deploy):
#   COMPOSE_DIR, PG_SERVICE, PG_USER, PG_DB, BACKUP_DIR, BACKUP_REMOTE
# BACKUP_REMOTE is an rsync destination, e.g. "myserver:/srv/backups/loyalty"
# (set it in a unit drop-in, see deploy/README.md §8).

set -euo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-/var/www/Loyalty}"
PG_SERVICE="${PG_SERVICE:-db}"
PG_USER="${PG_USER:-postgres}"
PG_DB="${PG_DB:-loyalty}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/loyalty}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}"

DAILY_KEEP_DAYS=14
WEEKLY_KEEP_DAYS=56   # 8 Sundays

# Lock lives in BACKUP_DIR: the unit runs as User=admin and cannot create
# files in /run/lock (root:lock). bootstrap.sh pre-creates BACKUP_DIR.
mkdir -p "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || { echo "backup already running, skipping"; exit 0; }
stamp="$(date +%Y%m%d-%H%M)"
file="$BACKUP_DIR/loyalty-$stamp.dump"

echo "dumping $PG_DB -> $file"
docker compose -f "$COMPOSE_DIR/compose.yaml" exec -T "$PG_SERVICE" \
  pg_dump -U "$PG_USER" -Fc "$PG_DB" > "$file"

# Validate the dump inside the container (pg_restore may be absent on the host).
if ! docker compose -f "$COMPOSE_DIR/compose.yaml" exec -T "$PG_SERVICE" \
  pg_restore --list < "$file" > /dev/null; then
  echo "ERROR: dump failed validation, keeping the file for inspection" >&2
  exit 1
fi
echo "dump ok: $(du -h "$file" | cut -f1)"

# Rotation by the date encoded in the filename: Sunday copies live 8 weeks,
# everything else 14 days.
now="$(date +%s)"
for f in "$BACKUP_DIR"/loyalty-*.dump; do
  [ -e "$f" ] || continue
  name="$(basename "$f")"
  date_part="${name#loyalty-}"; date_part="${date_part%%-*}"
  d="$(date -d "$date_part" +%s 2>/dev/null)" || continue
  dow="$(date -d "$date_part" +%u 2>/dev/null)" || continue
  keep_days=$(( dow == 7 ? WEEKLY_KEEP_DAYS : DAILY_KEEP_DAYS ))
  if (( d + keep_days * 86400 < now )); then
    echo "rotating out $name (${keep_days}d policy)"
    rm -- "$f"
  fi
done

if [ -n "$BACKUP_REMOTE" ]; then
  echo "rsyncing to $BACKUP_REMOTE"
  rsync -a "$BACKUP_DIR"/ "$BACKUP_REMOTE"
fi

echo "backup finished: $file"
