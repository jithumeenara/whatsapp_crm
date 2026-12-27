#!/usr/bin/env bash
# Everyday update for one customer VPS: new code, and any new database
# migrations it brings (after a verified database backup).
#
#   bash code-update.sh <app-dir> <pm2-name>
#
# Every step is checked; the first failure stops the script. If the build
# or the start fails, it puts the previous code back by itself (migrations
# only ever add, so the old code runs on the newer database).
# Secret values are never printed. Run it from your own shell (not sudo).

set -u
APP_DIR="${1:?app directory, e.g. /home/deploy/CRM/Whatsapp-CRM}"
PM2_NAME="${2:?pm2 app name, e.g. spcrm}"
say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ✅ %s\n' "$*"; }
stop() { printf '\n   ❌ %s\n   Send this output.\n' "$*"; exit 1; }

cd "$APP_DIR" || stop "No folder $APP_DIR"

# One update at a time. A second run while one is still building would stop
# the app, delete its build and collide (ACSTI, 27 Dec 2026). A directory with
# the runner's pid, not flock: a held file descriptor would be inherited by a
# pm2 daemon started meanwhile and keep the lock forever.
LOCK="$HOME/.crm-code-update.lock"
# Taken atomically: a private folder holding our pid is renamed into place
# (a rename onto an existing lock fails), so the pid is never missing.
take_lock() {
  rm -rf "$LOCK.new.$$"
  mkdir "$LOCK.new.$$" 2>/dev/null && echo $$ > "$LOCK.new.$$/pid" \
    && mv -T "$LOCK.new.$$" "$LOCK" 2>/dev/null && return 0
  rm -rf "$LOCK.new.$$"; return 1
}
if ! take_lock; then
  LPID="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$LPID" ] && kill -0 "$LPID" 2>/dev/null; then
    stop "Another update is still running (process $LPID). Wait for its DONE or ROLLBACK line; nothing was changed. (If you are sure none is running: rm -r ~/.crm-code-update.lock)"
  fi
  # A lock left by a run that was killed. Only one run wins the move.
  mv -T "$LOCK" "$LOCK.stale.$$" 2>/dev/null && rm -rf "$LOCK.stale.$$"
  take_lock || stop "Another update took the lock just now. Wait for it; nothing was changed."
fi
APP_STOPPED=0
trap '[ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK"' EXIT
trap '[ "$APP_STOPPED" = 1 ] && printf "\n   ❌ Interrupted after the app was stopped: THE SITE MAY BE DOWN. Run this script again (it builds and starts the app) and send the output.\n"; exit 1' TERM INT HUP

# Logs that may hold app output stay private (not in a shared /tmp).
LOGS="$HOME/.crm-update-logs"
mkdir -p "$LOGS" && chmod 700 "$LOGS" || stop "Could not create $LOGS"

# One field of the app's pm2 entry (status, pm_err_log_path...), from pm2 jlist
# read by node (the JSON is pm2's last line starting with "["). Fails if pm2
# does not know the app.
pm2_info() {
  pm2 jlist 2>/dev/null | node -e '
    let s = ""
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const line = s.split("\n").reverse().find((l) => l.trim().startsWith("[")) || "[]"
      let list = []
      try { list = JSON.parse(line) } catch {}
      const app = Array.isArray(list) ? list.find((p) => p && p.name === process.argv[1]) : null
      if (!app) process.exit(1)
      const v = app.pm2_env ? app.pm2_env[process.argv[2]] : ""
      process.stdout.write(v === undefined || v === null ? "" : String(v))
    })' -- "$PM2_NAME" "$1"
}
pm2_known() { pm2_info status >/dev/null; }
# The app is missing from pm2 (its list emptied): bring the saved list back once.
pm2_ensure() {
  pm2_known && return 0
  printf '   pm2 lost the app; restoring its saved list (pm2 resurrect)\n'
  pm2 resurrect >/dev/null 2>&1
  pm2_known
}
# The error log's length now, so the start check reads only new lines.
mark_err_log() {
  ERR_LOG="$(pm2_info pm_err_log_path 2>/dev/null)"
  ERR_FROM=0
  [ -n "$ERR_LOG" ] && [ -f "$ERR_LOG" ] && ERR_FROM="$(wc -l < "$ERR_LOG")"
}
ERR_LOG=""; ERR_FROM=0

# Waits up to 90 s for the login page; sets CODE.
wait_login() {
  CODE=000
  for _ in $(seq 1 30); do
    sleep 3
    if [ "${1:-}" = check ] && [ -n "$ERR_LOG" ] && [ -f "$ERR_LOG" ] \
      && tail -n +"$((ERR_FROM + 1))" "$ERR_LOG" 2>/dev/null | grep -q 'Refusing to start'; then
      CODE=refused; return 1
    fi
    CODE="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:${PORT:-3000}/login)"
    [ "$CODE" = 200 ] && return 0
  done
  return 1
}

OLD="$(git rev-parse HEAD)"
REPAIR=0

say "1. Checks"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || stop "Node $(node -v) is too old (22 or newer needed)"
grep -qE '^APP_ENV=' .env && stop "APP_ENV is set in .env — it must not be on a live server"
FREE_MB="$(df -Pm . | awk 'NR==2{print $4}')"
[ "$FREE_MB" -ge 2000 ] || stop "Less than 2 GB free disk"
ok "Node $(node -v), disk ${FREE_MB} MB free"
# Before anything changes: pm2 must know the app, or no restart can work.
pm2_known || stop "pm2 does not know an app named '$PM2_NAME' (see: pm2 ls). If the list is empty run: pm2 resurrect, check pm2 ls and the site, then run this again. Nothing was changed."
ok "pm2 app '$PM2_NAME' found"

say "2. New code"
git fetch -q origin || stop "git fetch failed"
# A server's own `npm install` rewrites package-lock.json; that file alone may be reset.
CHANGED="$(git status --porcelain --untracked-files=no)"
if [ -n "$CHANGED" ]; then
  if [ -z "$(printf '%s\n' "$CHANGED" | grep -v 'package-lock\.json$')" ]; then
    git checkout -- package-lock.json || stop "Could not reset package-lock.json"
  else
    printf '%s\n' "$CHANGED" | sed 's/^/   /'
    stop "These files were changed on the server itself (listed above). Ask before continuing."
  fi
fi
NEW="$(git rev-parse origin/master)"
if [ "$NEW" = "$OLD" ]; then
  if [ -f .next/BUILD_ID ] && [ "$(pm2_info status)" = online ]; then
    ok "Already at ${OLD:0:7} — nothing to update"; exit 0
  fi
  # An earlier run was stopped half-way: same code, but no build or the app is not running.
  ok "Already at ${OLD:0:7}, but the app is not running or not built — building and starting it again"
  REPAIR=1
fi
# New migration files in this update (added, not edited), by number.
MIGS="$(git diff --relative --diff-filter=A --name-only "$OLD" "$NEW" -- supabase/migrations | sed -n 's#^supabase/migrations/\([0-9]\{3\}\)_.*\.sql$#\1#p' | sort -u)"
if [ -n "$MIGS" ]; then
  MIG_FROM="$(printf '%s\n' "$MIGS" | head -1)"; MIG_TO="$(printf '%s\n' "$MIGS" | tail -1)"
  [ "$((10#$MIG_FROM))" -ge 145 ] || stop "This update carries old migrations ($MIG_FROM…) — ask before continuing"
  ok "new database migrations: $(printf '%s ' $MIGS)"
  STAMP="$(date +%F-%H%M)"
  val() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | tr -d '"\r\n'; }
  if [ -f scripts/pg-env.sh ]; then source scripts/pg-env.sh >/dev/null; fi
  if [ -n "${PGDATABASE:-}" ]; then
    pg_dump -Fc -f "$HOME/crm-before-update-$STAMP.dump" || stop "Database backup failed — nothing was changed"
  else
    pg_dump -Fc -f "$HOME/crm-before-update-$STAMP.dump" "$(val DATABASE_URL | sed 's/?schema=public//')" || stop "Database backup failed — nothing was changed"
  fi
  chmod 600 "$HOME/crm-before-update-$STAMP.dump"
  pg_restore -l "$HOME/crm-before-update-$STAMP.dump" >/dev/null || stop "Backup file is not readable — nothing was changed"
  ok "database backup: ~/crm-before-update-$STAMP.dump (delete it after a week)"
fi
git merge -q --ff-only origin/master || stop "Could not move to the new code. Run: git status"
ok "now at $(git rev-parse --short HEAD) (was ${OLD:0:7})"

rollback() {
  say "ROLLBACK to ${OLD:0:7}"
  if git checkout -q "$OLD" && npm ci --no-audit --no-fund >/dev/null 2>&1 && npx prisma generate >/dev/null 2>&1 \
    && NODE_ENV=production NEXT_SKIP_TYPECHECK=1 NEXT_BUILD_CPUS=1 NODE_OPTIONS="--max-old-space-size=1536" npm run build >"$LOGS/rollback-build.log" 2>&1 \
    && [ -f .next/BUILD_ID ]; then
    ok "old version built again"
  else
    printf '   ❌ The old version did not build again (see ~/.crm-update-logs/rollback-build.log).\n'
  fi
  CODE="not checked"
  pm2_ensure
  if R_OUT="$(NODE_ENV=production pm2 restart "$PM2_NAME" --update-env 2>&1)" && wait_login; then
    printf '   Old version restored and started (login page answers 200).\n'
  else
    printf '%s\n' "$R_OUT" | tail -8 | sed 's/^/   /'
    printf '\n   ❌ THE SITE IS DOWN: the old version did not start either (login page: %s).\n' "${CODE:-not checked}"
    printf '   Do not run this script again yet. Send this output and: pm2 ls\n'
  fi
  stop "$1"
}

say "3. Packages"
# A repair run reinstalls too: the stopped run may have been inside npm ci.
if [ "$REPAIR" = 1 ] || git diff --relative --name-only "$OLD" HEAD | grep -qE '^(package(-lock)?\.json|prisma/schema\.prisma)$'; then
  npm ci --no-audit --no-fund >"$LOGS/npm-ci.log" 2>&1 || rollback "npm ci failed — see ~/.crm-update-logs/npm-ci.log"
  npx prisma generate >/dev/null 2>&1 || rollback "prisma generate failed"
  ok "packages installed"
else
  ok "no package changes — skipped"
fi

if [ -n "$MIGS" ]; then
  say "3b. Database migrations $MIG_FROM–$MIG_TO"
  # Each file runs as one transaction; a failing one leaves nothing half-done.
  bash scripts/apply-migrations.sh "$MIG_FROM" "$MIG_TO" || rollback "A migration failed (that file changed nothing)"
  npx prisma generate >/dev/null 2>&1 || rollback "prisma generate failed"
  ok "migrations applied"
fi

say "4. Build (app stopped meanwhile to free memory)"
APP_STOPPED=1
pm2 stop "$PM2_NAME" >/dev/null 2>&1
rm -f .next/BUILD_ID
NODE_ENV=production NEXT_SKIP_TYPECHECK=1 NEXT_BUILD_CPUS=1 NODE_OPTIONS="--max-old-space-size=1536" npm run build >"$LOGS/build.log" 2>&1
[ -f .next/BUILD_ID ] || rollback "Build failed — see ~/.crm-update-logs/build.log"
ok "build done"

say "5. Start in production mode"
pm2_ensure || rollback "pm2 does not know the app '$PM2_NAME' and pm2 resurrect did not bring it back"
mark_err_log
if ! S_OUT="$(NODE_ENV=production pm2 restart "$PM2_NAME" --update-env 2>&1)"; then
  printf '%s\n' "$S_OUT" | tail -8 | sed 's/^/   /'
  rollback "pm2 could not start the app (its message is above)"
fi

# The new version's last log lines, printed BEFORE any rollback restarts the app
# and the evidence scrolls away. Error log first, then the normal one.
show_logs() {
  printf '\n   --- last lines of the new version'"'"'s error log ---\n'
  pm2 logs "$PM2_NAME" --err --lines 40 --nostream 2>&1 | tail -45 | sed 's/^/   /'
  printf '\n   --- last lines of its normal log ---\n'
  pm2 logs "$PM2_NAME" --out --lines 25 --nostream 2>&1 | tail -30 | sed 's/^/   /'
}

# A new version can take a while to start (a slower machine, a newer Node, a
# first load of the code): wait for the login page for up to 90 seconds instead
# of a fixed 15, and say plainly what was seen. It used to roll back a build
# that was merely still starting.
if ! wait_login check; then
  show_logs
  [ "$CODE" = refused ] && rollback "The new code refused to start"
  rollback "Login page still answered $CODE after 90 seconds"
fi
ok "login page answers 200"
pm2 save >/dev/null 2>&1

say "DONE ✅  $(git rev-parse --short HEAD) is live"
