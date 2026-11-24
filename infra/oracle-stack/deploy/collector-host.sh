#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
trap 'echo "Collector host check failed at script line $LINENO." >&2' ERR

unit=recount-collector.service
binary=/usr/local/bin/recount-collector
mode=$1

[[ $(uname -m) == aarch64 ]]

if [[ $mode == upgrade ]]; then
    [[ -x $binary && $(systemctl show --property=LoadState --value "$unit") == loaded ]]
    expected_binary=$2
    expected_version=$3
    archive_digest=$4
    : "${download_url:?Missing signed download URL}"
    # Stage on the destination filesystem so replacing a running binary is atomic.
    staging=$(mktemp -d /usr/local/bin/.recount-release.XXXXXXXX)
    trap 'rm -rf -- "$staging"' EXIT
    printf 'url = "%s"\n' "$download_url" | curl --disable --config - --fail --silent \
        --proto '=https' --retry 2 --retry-max-time 30 --connect-timeout 10 --max-time 30 \
        --output "$staging/release.tar.gz"
    printf '%s  %s\n' "$archive_digest" "$staging/release.tar.gz" | sha256sum -c - >/dev/null
    tar -xOzf "$staging/release.tar.gz" recount-collector > "$staging/recount-collector"
    printf '%s  %s\n' "$expected_binary" "$staging/recount-collector" | sha256sum -c - >/dev/null
    chmod 0755 "$staging/recount-collector"
    [[ $("$staging/recount-collector" --version) == "$expected_version" ]]
    mv -fT "$staging/recount-collector" "$binary"
    systemctl restart "$unit"
fi

cutoff=$(date +%s%N)
systemctl is-active --quiet "$unit"
pid=$(systemctl show --property=MainPID --value "$unit")
invocation=$(systemctl show --property=InvocationID --value "$unit")
[[ $pid =~ ^[1-9][0-9]*$ && $invocation =~ ^[a-f0-9]{32}$ ]]
[[ /proc/$pid/exe -ef $binary ]]
grep -zFxq 'OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.recount.cloud' "/proc/$pid/environ"

if [[ $mode == check ]]; then
    echo "Installed collector is active"
    exit 0
fi
[[ $mode == upgrade || $mode == verify ]]
expected_binary=$2
expected_version=$3
printf '%s  %s\n' "$expected_binary" "$binary" | sha256sum -c - >/dev/null
[[ $("$binary" --version) == "$expected_version" ]]

for ((attempt = 0; attempt < 36; attempt++)); do
    systemctl is-active --quiet "$unit"
    [[ $(systemctl show --property=InvocationID --value "$unit") == "$invocation" ]]
    # An accepted retry from the existing queue is not proof of a fresh export.
    if journalctl --quiet --no-pager --since '4 minutes ago' --output=cat \
        "_SYSTEMD_INVOCATION_ID=$invocation" "_PID=$pid" |
        awk -v cutoff="$cutoff" '
            match($0, /Accepted collector batch created_ns=[0-9]+/) {
                timestamp = substr($0, RSTART, RLENGTH)
                sub(/^.*=/, "", timestamp)
                if (length(timestamp) == length(cutoff) && "t" timestamp > "t" cutoff) accepted = 1
            }
            END { exit !accepted }
        '
    then
        systemctl is-active --quiet "$unit"
        [[ $(systemctl show --property=InvocationID --value "$unit") == "$invocation" ]]
        printf '%s: active; fresh export accepted\n' "$expected_version"
        exit 0
    fi
    sleep 5
done
echo "No fresh export was accepted for the running release." >&2
exit 1
