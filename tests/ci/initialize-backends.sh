#!/usr/bin/env bash
set -euo pipefail

[[ ${CI:-} == true && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]]
[[ ${COMPOSE_PROJECT_NAME:-} == "recount-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:?}" ]]
[[ -n ${COMPOSE_FILE:?} && -n ${COMPOSE_ENV_FILES:?} && -n ${GITHUB_ENV:?} ]]
existing=$(docker compose ps --all --quiet)
[[ -z $existing ]] || { echo 'CI initialization requires a fresh job-owned project' >&2; exit 1; }

initialize() {
    local role=$1 key identity
    just --no-dotenv local init "$role"
    # Just's --quiet also suppresses command stdout, including the identity.
    identity=$(just --no-dotenv local data-identity "$role")
    [[ $identity =~ ^[A-Za-z0-9_-]+$ ]] || { echo 'Initializer did not establish one concrete identity' >&2; exit 1; }
    key="RECOUNT_${role^^}_DATA_ID"
    export "$key=$identity"
    printf '%s=%s\n' "$key" "$identity" >> "$GITHUB_ENV"
}

# The broker accepts only SCRAM clients; each job owns its credentials.
secrets=$PWD/.state/ci/kafka-secrets
bash infra/kafka/render-secrets.sh "$secrets"
export RECOUNT_KAFKA_SECRETS_DIRECTORY=$secrets
printf 'RECOUNT_KAFKA_SECRETS_DIRECTORY=%s\n' "$secrets" >> "$GITHUB_ENV"

initialize postgres
initialize kafka
docker compose up --no-build --no-recreate --no-deps --detach --wait --wait-timeout 180 postgres kafka
just --no-dotenv local topics-create
just --no-dotenv local topics-verify
initialize clickhouse
just --no-dotenv local up

# Storage and participant tests create topics and groups under the job's namespace,
# which the configured per-topic ACLs do not cover.
namespace=${RECOUNT_STORAGE_TEST_NAMESPACE:?}
grant() {
    docker compose --profile tools run --rm --no-deps --entrypoint /opt/kafka/bin/kafka-acls.sh kafka-topics \
        --bootstrap-server kafka:9092 --command-config /run/recount-kafka/admin.properties \
        --add --resource-pattern-type prefixed "$@" > /dev/null
}
grant --allow-principal User:clickhouse --operation Read --topic "$namespace." --group "$namespace."
grant --allow-principal User:ingestion-api --operation Write --operation DescribeConfigs --topic "$namespace."
printf 'RECOUNT_KAFKA_TEST_ADMIN_PASSWORD_FILE=%s\n' "$secrets/admin.password" >> "$GITHUB_ENV"
