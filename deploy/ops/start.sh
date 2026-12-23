#!/bin/sh
# Runs after the native entrypoint's ownership check and privilege drop.
set +x
set -eu
umask 077
cd /app
test "$(id -u)" != 0
test -f server/dist-runtime/index.mjs
# Private entry modes are selected by this script only. Do not inherit a
# write capability or let it reach the board, account or migration process.
jq -en '[env | keys[] | select(startswith("BPROJECT_PRIVATE_") or startswith("BPROJECT_CONTINUITY"))] == []' >/dev/null
unset DATABASE_MIGRATION_URL
sh /ops/limits.sh node
test "$(cat /sys/fs/cgroup/pids.max)" = 192
test "$(ulimit -c)" = 0
test "$NODE_OPTIONS" = --max-old-space-size=416
test "$#" = 1

secret() {
    value=$(cat "/run/bproject/$1")
    case "$value" in *[!0-9a-f]*|'') exit 1 ;; esac
    test "${#value}" = 64
    printf %s "$value"
}

case "$1" in
  migrate|entitlements|entitlements-check|continuity|continuity-check)
    test -z "${PUQI_WORKSPACE+x}"
    jq -en '[env | keys[] | select(startswith("BPROJECT_SLACK_") or startswith("BPROJECT_DEVICE")
            or startswith("BPROJECT_ASSISTANT") or startswith("BPROJECT_KNOWLEDGE"))] == []' >/dev/null
    case "$1" in
      continuity|continuity-check)
        test "$NODE_ENV" = production
        test "$PAPERCLIP_DEPLOYMENT_MODE" = authenticated
        test "$PAPERCLIP_DEPLOYMENT_EXPOSURE" = private
        test "$PAPERCLIP_DISABLE_CWD_ENV_FILE" = true
        test "$TSX_DISABLE_CACHE" = 1
        jq -en '[env | keys[] | select(startswith("BPROJECT_") or startswith("BETTER_AUTH_")
          or startswith("DATABASE_") or startswith("PAPERCLIP_SECRETS_") or endswith("_SECRET")
          or endswith("_SECRET_FILE"))] == []' >/dev/null
        for file in /run/bproject/* /run/bproject/.[!.]* /run/bproject/..?*; do
            test ! -L "$file"
            test ! -e "$file" || test "$file" = /run/bproject/password
        done
        ;;
    esac
    password=$(secret password)
    export DATABASE_URL="postgres://bproject_migrator:$password@db:5432/bproject"
    if [ "$1" != migrate ]; then
        test "$(id -u)" = 1000
        test -t 0 && test -t 1 && test -t 2 || exit 1
        test "$PAPERCLIP_TELEMETRY_DISABLED" = 1
        test -z "${BPROJECT_CARD_RISK_ENABLED-}${BPROJECT_PRICING_DATABASE_URL-}"
        test ! -e /run/bproject/auth
        case "$1" in
          continuity|continuity-check)
            export BPROJECT_MANUAL_ONLY=1
            if [ "$1" = continuity ]; then
                export BPROJECT_PRIVATE_CONTINUITY=1
            else
                export BPROJECT_PRIVATE_CONTINUITY=check
            fi
            exec node --import /app/packages/db/node_modules/tsx/dist/loader.mjs \
                /app/server/src/scripts/bproject-continuity.ts 3>&2 >/dev/null 2>&1
            ;;
        esac
        if [ "$1" = entitlements ]; then
            export BPROJECT_PRIVATE_ENTITLEMENTS=1
        else
            export BPROJECT_PRIVATE_ENTITLEMENTS=check
        fi
        exec node --import /app/packages/db/node_modules/tsx/dist/loader.mjs \
            /app/server/src/scripts/bproject-entitlements.ts 3>&2 >/dev/null 2>&1
    fi
    # Keep both native output streams private. Only the fixed diagnostic uses fd 3.
    cd packages/db
    exec node --import ./node_modules/tsx/dist/loader.mjs /ops/migrate.mjs 3>&2 >/dev/null 2>&1
    ;;
  serve|check|enroll|signup)
    test "$BPROJECT_MANUAL_ONLY" = 1
    test "$PUQI_WORKSPACE" = 1
    test "$PAPERCLIP_AUTH_DISABLE_SIGN_UP" = false
    test "$PAPERCLIP_AUTH_RATE_LIMIT_ENABLED" = true
    # Repeat the pin checks before listening, including on Docker restarts.
    for marker in PUQI_WORKSPACE puqiWorkspace BPROJECT_PRIVATE_CLAIM puqiRecipientSecret; do
        grep -Fwq "$marker" server/dist-runtime/*.mjs
    done
    # An invitation chunk alone cannot establish that the claim route is safe.
    gate="BPROJECT_PRIVATE_CLAIM[^{}]*[.]signUpDisabled[[:space:]]*"
    grep -zEq "${gate}[|][|]" server/dist-runtime/*.mjs
    legacy_status=0
    grep -zEq "${gate}&&" server/dist-runtime/*.mjs || legacy_status=$?
    test "$legacy_status" = 1  # No match, not a read error.
    if [ "$1" = serve ]; then
        # The static directory must not link to private files in the container.
        model=/app/ui/dist/puqi-model-v1
        test ! -w "$model"
        links=$(find "$model" -type l -print -quit)
        test -z "$links"
        for file in wllama.js wllama.wasm Qwen3-0.6B-Q4_K_M.gguf; do
            test -f "$model/$file"
            test -s "$model/$file"
            test -r "$model/$file"
        done
    fi
    test "$PAPERCLIP_ADAPTERS" = '[]'
    test "$BPROJECT_CARD_RISK_ENABLED" = 0
    test "$BPROJECT_DEVICES_ENABLED" = 0
    test "$PAPERCLIP_SECRETS_PROVIDER" = local_encrypted
    test "$PAPERCLIP_SECRETS_STRICT_MODE" = true
    test -z "${PAPERCLIP_SECRETS_MASTER_KEY+x}${PAPERCLIP_SECRETS_MASTER_KEY_FILE+x}"
    # This package has no installation or trusted proxy. Check keys without
    # printing the environment, also on private account runs and restarts.
    test "$BPROJECT_SLACK_COMMANDS_ENABLED" = 0
    test "$PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED" = false
    test "$PAPERCLIP_DEPLOYMENT_MODE" = authenticated
    test "$PAPERCLIP_DEPLOYMENT_EXPOSURE" = private
    test -z "${PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN+x}${PAPERCLIP_MANAGED_CONFIG+x}"
    test "$PAPERCLIP_AUTH_BASE_URL_MODE" = explicit
    test "$PAPERCLIP_PUBLIC_URL" = http://127.0.0.1:17127
    test -z "${TRUST_PROXY+x}${PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL+x}"
    test -z "${PAPERCLIP_AUTH_PUBLIC_BASE_URL+x}${PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL+x}${BETTER_AUTH_URL+x}${BETTER_AUTH_BASE_URL+x}"
    # Both manual features use only the authenticated board session.
    jq -en '([env | keys[] | select(startswith("BPROJECT_ASSISTANT") or startswith("BPROJECT_KNOWLEDGE"))] == []) and
            ([env | keys[] | select(startswith("BPROJECT_SLACK_"))] == ["BPROJECT_SLACK_COMMANDS_ENABLED"]) and
            ([env | keys[] | select(startswith("BPROJECT_DEVICE"))] == ["BPROJECT_DEVICES_ENABLED"])' >/dev/null
    test "$PAPERCLIP_RUNNER_NETWORK_ACCESS" = disabled
    test "$HEARTBEAT_SCHEDULER_ENABLED" = false
    ;;
  *) exit 2 ;;
esac

app=$(secret password)
pricing=$(secret pricing)
export DATABASE_URL="postgres://bproject_app:$app@db:5432/bproject"
export BPROJECT_PRICING_DATABASE_URL="postgres://bproject_pricing:$pricing@db:5432/bproject"
if [ "$1" = check ]; then exec node /ops/guard.mjs serve; fi
BETTER_AUTH_SECRET=$(secret auth)
PAPERCLIP_AGENT_JWT_SECRET=$(secret agent)
PAPERCLIP_TOOL_ACTION_SIGNING_SECRET=$(secret tool)
PAPERCLIP_DECISION_SIGNING_SECRET=$(secret decision)
PAPERCLIP_SECRETS_MASTER_KEY=$(secret master)
export BETTER_AUTH_SECRET PAPERCLIP_AGENT_JWT_SECRET PAPERCLIP_TOOL_ACTION_SIGNING_SECRET
export PAPERCLIP_DECISION_SIGNING_SECRET PAPERCLIP_SECRETS_MASTER_KEY
node /ops/guard.mjs "$1"

case "$1" in
    serve) exec node server/dist-runtime/index.mjs ;;
    enroll|signup)
        # One-off app with no published ports, reachable ONLY inside its namespace.
        export HOST=127.0.0.1 PAPERCLIP_BIND=loopback PAPERCLIP_LOG_LEVEL=silent
        if [ "$1" = signup ]; then export BPROJECT_PRIVATE_CLAIM=1; fi
        exec node /ops/claim.mjs "$1" ;;
    *) exit 2 ;;
esac
