# Set up project collectors

Collectors enroll themselves into a project with an enrollment key; [collector enrollment](collector-enrollment.md) explains the mechanism. Effective project admins manage enrollment keys at **Project settings → Collectors**. Nodes are listed under **Data → Nodes** in the project navigation, where every project role can search them and effective project admins revoke or delete them. Organization owners and admins have effective project admin access; project readers cannot see the enrollment keys.

## Download the Linux collector

In **Data → Nodes**, choose **Install collector** to open **Project settings → Collectors**. Download the archive and SHA-256 file for `amd64` (`x86_64`) or `arm64` (`aarch64`). Run `uname -m` on the node if you are unsure. If the web build does not specify a release, choose an archive from GitHub Releases that matches your server build.

From the directory containing both downloads, verify the archive before extracting it. For example, on an `amd64` node:

```sh
sha256sum -c recount-collector-amd64.tar.gz.sha256
tar -xzf recount-collector-amd64.tar.gz
sudo install -m 0755 recount-collector /usr/local/bin/recount-collector
```

## Create an enrollment key

1. Choose **Create enrollment key**.
2. Enter a name that identifies the fleet or environment, such as `prod-linux`.
3. Optionally add comma-separated labels, which every node enrolled with the key receives, a node limit and an expiry. Use a short expiry and a limit for one-off keys.
4. Create the key and save it from the reveal dialog. The key is shown only once; hiding the dialog, reloading or leaving the page discards it. If it is lost, revoke the key and create another.

New Linux keys allow GPU, process and container resources and use a maximum submission age of 3600 seconds with 60 seconds of clock skew. Existing and explicit kind grants are not widened. Keep each collector's queue lifetime no greater than the submission age.

Store the key where only the collector's user can read it, without putting it in command arguments, shell history, URLs or tickets:

```sh
sudo install -d -m 0700 /etc/recount-collector
sudo sh -c 'umask 077; cat > /etc/recount-collector/enrollment.key'
```

Paste the key, press Enter, then Ctrl-D. Configuration management can install the same file on every machine in the fleet.

## Run the collector

The [Linux collector configuration](../apps/collector/README.md#configuration) is authoritative for flags and environment variables. Each machine needs:

- `RECOUNT_COLLECTOR_ENROLLMENT_URL`: the web application URL, `https://app.recount.cloud` for the hosted stack.
- `RECOUNT_COLLECTOR_ENROLLMENT_KEY_FILE`: the path of the private key file, not the key itself.
- `RECOUNT_COLLECTOR_STATE_DIRECTORY`: a persistent private directory for the node identity.
- `OTEL_EXPORTER_OTLP_ENDPOINT`: the [ingestion API's](../apps/ingestion-api/README.md) OTLP/gRPC endpoint, `https://ingest.recount.cloud` for the hosted stack. The web application URL is not an ingestion endpoint.
- A verified process namespace ID and visibility, as described in the collector README.

```sh
RECOUNT_COLLECTOR_ENROLLMENT_URL=https://app.recount.cloud \
RECOUNT_COLLECTOR_ENROLLMENT_KEY_FILE=/etc/recount-collector/enrollment.key \
RECOUNT_COLLECTOR_STATE_DIRECTORY=/var/lib/recount-collector/node \
RECOUNT_COLLECTOR_QUEUE_DIRECTORY=/var/lib/recount-collector \
OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.recount.cloud \
RECOUNT_COLLECTOR_VISIBILITY=host \
recount-collector
```

On first start the collector enrolls and appears in the **Nodes** table with its hostname and machine ID. Later starts reuse the stored identity, so the key file can be removed once the node is listed.

HTTPS OTLP endpoints use rustls with system and WebPKI trust roots to verify the server certificate and hostname. Verification cannot be disabled. A public endpoint can use Caddy with a Let's Encrypt certificate to terminate TLS and proxy gRPC over HTTP/2 to the ingestion API. Plaintext `http://` endpoints remain available for local lab use on loopback or trusted private networks. Follow the [stack guide](../infra/README.md) for initialization, schema artifacts and endpoint publication.

## Revoke and remove

- **Revoke an enrollment key** to stop new enrollments. Nodes it already enrolled keep working.
- **Revoke nodes** from the Nodes table to stop their submissions within about 30 seconds. They stay listed with status Revoked.
- **Delete nodes** to revoke them and remove them from the list. Their telemetry stays queryable. The machine can enroll again as a new node after its `node.json` and `node.key` are removed.

Records already accepted into Kafka may finish normalization after a node is revoked; the normalizer does not check node state. Private project reads still authorize independently. An ingestion acknowledgement confirms raw publication, not immediate ClickHouse queryability.
