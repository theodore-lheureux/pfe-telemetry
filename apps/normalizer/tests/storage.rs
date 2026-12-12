use prost::Message as _;
use rdkafka::{
    ClientConfig, Offset, TopicPartitionList,
    admin::{AdminClient, AdminOptions, NewTopic, TopicReplication},
    consumer::{BaseConsumer, CommitMode, Consumer},
    message::Message as _,
    producer::{FutureProducer, FutureRecord},
    util::Timeout,
};
use recount_telemetry_schema::{
    ANALYTICAL_COLUMNS, ddl::Schema, projection, series, wire::AnalyticalPoint,
};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Fixtures authenticate as the broker administrator when the broker requires SCRAM.
fn fixture_client(broker: &str) -> ClientConfig {
    let mut config = ClientConfig::new();
    config.set("bootstrap.servers", broker);
    let path = std::env::var_os("RECOUNT_KAFKA_TEST_ADMIN_PASSWORD_FILE");
    for (key, value) in recount_telemetry_validation::kafka_auth::from_file("admin", path)
        .unwrap()
        .into_iter()
        .flatten()
    {
        config.set(key, value);
    }
    config
}

fn setting(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("missing explicit integration setting: {name}"))
}

fn fixture(arguments: &[&str]) -> Vec<u8> {
    let arguments = if arguments.is_empty() {
        &["--storage"][..]
    } else {
        arguments
    };
    let result = Command::new(setting("RECOUNT_CONTRACT_FIXTURE"))
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    result.stdout
}

fn escaped(value: &str) -> String {
    value.bytes().map(|byte| format!("%{byte:02X}")).collect()
}

struct Storage {
    database: String,
    topic: String,
    /// The late topic the schema also reads; these cases publish only to `topic`.
    late: String,
    group: String,
    broker: String,
    observer: BaseConsumer,
    producer: FutureProducer,
}

impl Storage {
    async fn new(seed: bool, retention: bool) -> Self {
        assert_eq!(setting("RECOUNT_STORAGE_TEST_ALLOW_CREATE"), "1");
        let namespace = setting("RECOUNT_STORAGE_TEST_NAMESPACE");
        assert!(namespace.starts_with("recount."));
        assert!(
            namespace
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        );
        let unique = format!(
            "{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let database = format!("recount_tooling_{unique}");
        let topic = format!("{namespace}.storage.{unique}");
        let group = format!("{topic}.consumer");
        let late = format!("{topic}.late");
        let broker = setting("RECOUNT_STORAGE_TEST_BROKER");
        let admin: AdminClient<_> = fixture_client(&broker).create().unwrap();
        let topic_config = NewTopic::new(&topic, 1, TopicReplication::Fixed(1))
            .set("max.message.bytes", "2097152")
            .set("retention.bytes", "134217728")
            .set("retention.ms", if retention { "1000" } else { "21600000" })
            .set("segment.ms", if retention { "1000" } else { "3600000" });
        let late_config = NewTopic::new(&late, 1, TopicReplication::Fixed(1))
            .set("max.message.bytes", "2097152")
            .set("retention.bytes", "134217728");
        let results = admin
            .create_topics(
                &[topic_config, late_config],
                &AdminOptions::new().request_timeout(Some(Duration::from_secs(5))),
            )
            .await
            .unwrap();
        assert!(
            results.iter().all(Result::is_ok),
            "requires fresh owned topic: {results:?}"
        );
        let observer = Self::consumer(&broker, &group);
        let producer = fixture_client(&broker)
            .set("enable.idempotence", "true")
            .set("acks", "all")
            .set("message.timeout.ms", "10000")
            .create()
            .unwrap();
        let storage = Self {
            database,
            topic,
            late,
            group,
            broker,
            observer,
            producer,
        };
        eprintln!(
            "storage_allocation database={} topic={} group={}",
            storage.database, storage.topic, storage.group
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if storage
                .observer
                .fetch_watermarks(&storage.topic, 0, Duration::from_secs(1))
                .is_ok_and(|v| v == (0, 0))
            {
                break;
            }
            assert!(Instant::now() < deadline, "fresh topic not ready");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            storage.checkpoint(),
            Offset::Invalid,
            "fresh group must not already have a checkpoint"
        );
        if seed {
            let mut offsets = TopicPartitionList::new();
            offsets
                .add_partition_offset(&storage.topic, 0, Offset::Offset(0))
                .unwrap();
            storage.observer.assign(&offsets).unwrap();
            storage.observer.commit(&offsets, CommitMode::Sync).unwrap();
        }
        storage.sql(&format!("CREATE DATABASE {}", storage.database));
        storage
    }

    fn consumer(broker: &str, group: &str) -> BaseConsumer {
        fixture_client(broker)
            .set("group.id", group)
            .set("enable.auto.commit", "false")
            .set("enable.auto.offset.store", "false")
            .set("auto.offset.reset", "error")
            .set("allow.auto.create.topics", "false")
            .create()
            .unwrap()
    }

    fn sql(&self, query: &str) -> Vec<u8> {
        self.request(query, &[])
    }

    fn request(&self, query: &str, data: &[u8]) -> Vec<u8> {
        let url = setting("RECOUNT_CLICKHOUSE_TEST_URL");
        assert!(url.starts_with("http://") || url.starts_with("https://"));
        let mut child = Command::new("curl")
            .args([
                "--silent",
                "--show-error",
                "--fail-with-body",
                "--max-time",
                "10",
                "--user",
            ])
            .arg(format!(
                "{}:{}",
                setting("RECOUNT_CLICKHOUSE_TEST_USER"),
                setting("RECOUNT_CLICKHOUSE_TEST_PASSWORD")
            ))
            .arg(format!(
                "{}/?wait_end_of_query=1&query={}",
                url.trim_end_matches('/'),
                escaped(query)
            ))
            .args(["--data-binary", "@-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(data).unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(
            result.status.success(),
            "ClickHouse query failed: {} {}",
            String::from_utf8_lossy(&result.stderr),
            String::from_utf8_lossy(&result.stdout)
        );
        result.stdout
    }

    fn start(&self) {
        self.start_as(false);
    }

    /// With `late`, the late table reads this test's topic and group instead of the recent one.
    fn start_as(&self, late: bool) {
        self.start_with(late, false);
    }

    fn start_with(&self, late: bool, sparse: bool) {
        let internal = setting("RECOUNT_STORAGE_TEST_INTERNAL_BROKER");
        let other_group = format!("{}.other", self.group);
        let (topic, group, late_topic, late_group) = if late {
            (&self.late, &other_group, &self.topic, &self.group)
        } else {
            (&self.topic, &self.group, &self.late, &other_group)
        };
        let ddl = Schema {
            database: &self.database,
            bootstrap: &internal,
            topic,
            group,
            late_topic,
            late_group,
            partition_limit: setting("RECOUNT_STORAGE_TEST_OUTPUT_ROWS").parse().unwrap(),
            poll_ms: 100,
            flush_ms: recount_telemetry_schema::ddl::FLUSH_MS,
            if_not_exists: false,
        }
        .render()
        .unwrap();
        let ddl = if sparse {
            use recount_telemetry_schema::ddl::{FLUSH_MS, RECENT_CONSUMERS, RECENT_FLUSH_MS};
            // The sparse fixture uses one partition and checks a two-second
            // flush within five seconds, independently of production batching.
            ddl.replace(
                &format!("kafka_num_consumers = {RECENT_CONSUMERS},"),
                "kafka_num_consumers = 1,",
            )
            .replace(
                &format!("kafka_flush_interval_ms = {RECENT_FLUSH_MS};"),
                &format!("kafka_flush_interval_ms = {FLUSH_MS};"),
            )
        } else {
            ddl
        };
        for statement in ddl.split(';').filter(|s| !s.trim().is_empty()) {
            self.sql(statement);
        }
        self.sql(&format!(
            "SYSTEM STOP MERGES {}.metric_points",
            self.database
        ));
    }

    async fn publish(&self, body: &[u8]) -> i64 {
        let mut first = None;
        for row in decode(body) {
            let offset = self
                .publish_wire(&packet(row).encode_length_delimited_to_vec())
                .await;
            first.get_or_insert(offset);
        }
        first.expect("nonempty file fixture")
    }

    async fn publish_wire(&self, body: &[u8]) -> i64 {
        self.producer
            .send(
                FutureRecord::<(), _>::to(&self.topic)
                    .partition(0)
                    .payload(body),
                Timeout::After(Duration::from_secs(1)),
            )
            .await
            .map_err(|(error, _)| error)
            .unwrap()
            .offset
    }

    fn checkpoint(&self) -> Offset {
        let mut offsets = TopicPartitionList::new();
        offsets.add_partition(&self.topic, 0);
        self.observer
            .committed_offsets(offsets, Duration::from_secs(3))
            .unwrap()
            .find_partition(&self.topic, 0)
            .unwrap()
            .offset()
    }

    fn count(&self, logical: bool) -> usize {
        let bytes = self.sql(&format!(
            "SELECT count() FROM {}.metric_points {}",
            self.database,
            if logical { "FINAL" } else { "" }
        ));
        String::from_utf8(bytes).unwrap().trim().parse().unwrap()
    }

    async fn wait(&self, message: &str, seconds: u64, condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while !condition() {
            assert!(Instant::now() < deadline, "{message}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn errors(&self) -> String {
        String::from_utf8(self.sql(&format!("SELECT arrayStringConcat(`exceptions.text`, '\\n') FROM system.kafka_consumers WHERE database='{}' AND table='normalized_kafka' FORMAT TSVRaw", self.database))).unwrap()
    }

    async fn assert_blocked(&self, expected: Offset) {
        self.wait("consumer failure not visible", 30, || {
            !self.errors().trim().is_empty()
        })
        .await;
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert_eq!(self.checkpoint(), expected, "failed input was acknowledged");
        assert_eq!(self.count(false), 0, "failed input inserted a suffix");
    }

    async fn close(self) {
        self.sql(&format!("DROP DATABASE {} SYNC", self.database));
        let admin: AdminClient<_> = fixture_client(&self.broker).create().unwrap();
        let result = admin
            .delete_topics(
                &[&self.topic, &self.late],
                &AdminOptions::new().request_timeout(Some(Duration::from_secs(5))),
            )
            .await
            .unwrap();
        assert!(
            result.iter().all(Result::is_ok),
            "owned topic cleanup failed: {result:?}"
        );
    }
}

impl Drop for Storage {
    fn drop(&mut self) {
        // On assertion failure, stop only this test's consumers; leave Kafka evidence.
        if !std::thread::panicking() {
            return;
        }
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.sql(&format!("DROP DATABASE IF EXISTS {} SYNC", self.database))
        }));
    }
}

fn decode(mut bytes: &[u8]) -> Vec<AnalyticalPoint> {
    let mut rows = Vec::new();
    while !bytes.is_empty() {
        rows.push(AnalyticalPoint::decode_length_delimited(&mut bytes).unwrap());
    }
    rows
}

fn packet(mut point: AnalyticalPoint) -> AnalyticalPoint {
    let metadata = series::split(&mut point);
    point.stream_evidence = true;
    series::with_series(point, &metadata)
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn native_single_point_roundtrip_replay_sparse_flush_and_destination_recovery() {
    let storage = Storage::new(true, false).await;
    assert_eq!(
        fixture(&["--columns"]),
        ANALYTICAL_COLUMNS.as_bytes(),
        "stale fixture executable"
    );
    storage.start_with(false, true);
    assert_eq!(
        storage.sql(&format!(
            "SELECT sorting_key FROM system.tables WHERE database = '{}' AND name = 'metric_series'",
            storage.database
        )),
        b"project_id, metric_name, resource_id, series_id\n"
    );
    let body = fixture(&[]);
    assert_eq!(storage.publish(&body).await, 0);
    let reader = Storage::consumer(&storage.broker, &format!("{}.observer", storage.group));
    let mut offsets = TopicPartitionList::new();
    offsets
        .add_partition_offset(&storage.topic, 0, Offset::Offset(0))
        .unwrap();
    reader.assign(&offsets).unwrap();
    let message = reader.poll(Duration::from_secs(10)).unwrap().unwrap();
    assert_eq!(
        message.payload().unwrap(),
        packet(decode(&body).remove(0)).encode_length_delimited_to_vec(),
        "length-delimited point record changed bytes"
    );
    assert_eq!(
        storage
            .observer
            .fetch_watermarks(&storage.topic, 0, Duration::from_secs(3))
            .unwrap(),
        (0, 15)
    );
    storage
        .wait("point fixture not fully visible", 30, || {
            storage.count(true) == 15
        })
        .await;
    storage
        .wait("initial checkpoint not confirmed", 30, || {
            storage.checkpoint() == Offset::Offset(15)
        })
        .await;
    storage.publish(&body).await;
    storage
        .wait("physical replay not observed", 30, || {
            storage.count(false) >= 30
        })
        .await;
    assert_eq!(storage.count(true), 15);
    let db = &storage.database;
    let restore = |attrs: &str, markers: &str| {
        format!(
            "arraySort(a -> a.path, arrayConcat({attrs}, arrayMap(c -> c.node, e.{markers}))) AS {attrs}"
        )
    };
    for (view, final_clause) in [("verified_points", "FINAL"), ("verified_physical", "")] {
        storage.sql(&format!("CREATE VIEW {db}.{view} AS
        SELECT p.* EXCEPT (project_id,metric_name,series_id,stream_id,value_kind,statistics_present)
            REPLACE (if(value_kind=1,int_value,NULL) AS int_value, if(value_kind=2,double_value,NULL) AS double_value, {}),
            s.* EXCEPT (project_id,source_id,metric_name,series_id,logical_series_id,first_seen_unix_milli,last_seen_unix_milli,resource_attributes,point_attributes,host_id,monotonic),
            p.project_id AS project_id, p.metric_name AS metric_name, p.stream_id AS stream_id,
            s.source_id AS source_id,
            d.received_unix_nano AS received_unix_nano,
            d.min_event_unix_milli AS min_event_unix_milli, d.max_event_unix_milli AS max_event_unix_milli,
            nullIf(host_id,'') AS host_id, nullIf(toUInt8(monotonic),2) AS monotonic,
            d.delivery_request AS delivery_request, d.delivery_context_id AS delivery_context_id,
            c.delivery_context AS delivery_context, {}, {}
        FROM (SELECT * FROM {db}.metric_points {final_clause}) p
        INNER JOIN (SELECT * FROM {db}.metric_series FINAL) s USING (project_id,series_id)
        INNER JOIN (SELECT * FROM {db}.metric_streams FINAL) e ON p.project_id=e.project_id AND p.stream_id=e.stream_id
        INNER JOIN (SELECT * FROM {db}.deliveries FINAL) d
          ON p.project_id=d.project_id AND s.source_id=d.source_id
          AND p.raw_partition=d.raw_partition AND p.raw_offset=d.raw_offset
        INNER JOIN (SELECT * FROM {db}.delivery_contexts FINAL) c
          ON d.project_id=c.project_id AND d.source_id=c.source_id AND d.delivery_context_id=c.delivery_context_id",
        ["count","sum","min","max","scale","zero_count","zero_threshold","positive_offset","negative_offset"].into_iter().enumerate().map(|(i, name)| format!("if(bitTest(statistics_present,{i}),{name},NULL) AS {name}")).collect::<Vec<_>>().join(","),
        restore("resource_attributes", "resource_continuity"),
        restore("point_attributes", "point_continuity"),
        ));
    }
    let contract = include_str!("../../../infra/clickhouse/point-assertions.sql.in")
        .replace("__POINTS_TABLE__ FINAL", "__VERIFIED_POINTS__")
        .replace("__VERIFIED_POINTS__", &format!("{db}.verified_points"))
        .replace("__POINTS_TABLE__", &format!("{db}.verified_physical"));
    for statement in contract.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        storage.sql(statement);
    }
    let result = storage.sql(&format!("SELECT * FROM {db}.verified_points FORMAT Protobuf SETTINGS format_schema='recount.proto:AnalyticalPoint',format_protobuf_use_autogenerated_schema=0"));
    let path: PathBuf = std::env::temp_dir().join(format!("{}.pb", storage.database));
    std::fs::write(&path, result).unwrap();
    let verified = Command::new(setting("RECOUNT_CONTRACT_FIXTURE"))
        .args(["--verify", path.to_str().unwrap()])
        .output()
        .unwrap();
    std::fs::remove_file(path).unwrap();
    assert!(
        verified.status.success(),
        "{}",
        String::from_utf8_lossy(&verified.stderr)
    );
    storage
        .wait("replay checkpoint not confirmed", 30, || {
            storage.checkpoint() == Offset::Offset(30)
        })
        .await;
    let first = decode(&body)[0].encode_length_delimited_to_vec();
    let before = storage.count(false);
    let started = Instant::now();
    storage.publish(&first).await;
    storage
        .wait("sparse row did not flush within 5s", 5, || {
            storage.count(false) > before
        })
        .await;
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(storage.count(true), 15);
    storage
        .wait("sparse checkpoint not confirmed", 30, || {
            storage.checkpoint() == Offset::Offset(31)
        })
        .await;
    storage.sql(&format!(
        "DETACH TABLE {}.metric_points SYNC",
        storage.database
    ));
    storage.publish(&fixture(&["--ordinary-new"])).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        storage.checkpoint(),
        Offset::Offset(31),
        "unavailable destination acknowledged input"
    );
    storage.sql(&format!("ATTACH TABLE {}.metric_points", storage.database));
    storage
        .wait("new unique samples not recovered", 30, || {
            storage.count(true) == 19
        })
        .await;
    storage
        .wait("recovered checkpoint not confirmed", 30, || {
            storage.checkpoint() == Offset::Offset(35)
        })
        .await;
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn native_batching_preserves_rows_and_reduces_initial_part_creation() {
    let storage = Storage::new(true, false).await;
    storage.start();
    let seed = decode(&fixture(&[]))
        .into_iter()
        .find(|row| row.resource_id == "sensor-a")
        .unwrap();
    for index in 0..128u64 {
        let mut row = seed.clone();
        row.time_unix_milli += index;
        row.sample_id = vec![index as u8; 32];
        storage
            .publish_wire(&packet(row).encode_length_delimited_to_vec())
            .await;
    }
    storage
        .wait("batched rows not fully visible", 30, || {
            storage.count(true) == 128
        })
        .await;
    storage
        .wait("batched checkpoint not confirmed", 30, || {
            storage.checkpoint() == Offset::Offset(128)
        })
        .await;
    assert_eq!(storage.count(false), 128);
    let parts = storage.sql(&format!(
        "SELECT count(), max(rows) FROM system.parts WHERE database='{}' AND table='metric_points' AND active",
        storage.database
    ));
    let parts = String::from_utf8(parts).unwrap();
    let parts = parts
        .split_whitespace()
        .map(|value| value.parse::<usize>().unwrap())
        .collect::<Vec<_>>();
    // The recent table batches whatever the partition guard, since its points are recent.
    assert!(
        parts[0] < 128 && parts[1] > 1,
        "no insert batching: {parts:?}"
    );
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn poison_is_visible_without_rows_or_checkpoint_advance() {
    let storage = Storage::new(true, false).await;
    storage.start();
    storage.publish_wire(&[255; 12]).await;
    storage.assert_blocked(Offset::Offset(0)).await;
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn dead_letter_sink_catches_up_and_project_reads_deduplicate() {
    let storage = Storage::new(false, false).await;
    let topic = format!("{}.dead-letter", storage.topic);
    let admin: AdminClient<_> = fixture_client(&storage.broker).create().unwrap();
    let created = admin
        .create_topics(
            &[NewTopic::new(&topic, 1, TopicReplication::Fixed(1))],
            &AdminOptions::new(),
        )
        .await
        .unwrap();
    assert!(created.iter().all(Result::is_ok), "{created:?}");
    // Kafka accepts rejections while the ClickHouse consumer is down.
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64;
    for (project, offset) in [
        ("project-a", 12),
        ("project-b", 13),
        ("", 14),
        ("project-a", 12),
    ] {
        let body = serde_json::json!({
            "project_id": project, "raw_topic": "raw", "raw_offset": offset,
            "received_unix_nano": now, "rejected_unix_nano": now, "reason": "invalid_otlp"
        })
        .to_string();
        let key = format!("raw/0/{offset}");
        storage
            .producer
            .send(
                FutureRecord::to(&topic).key(&key).payload(&body),
                Timeout::After(Duration::from_secs(2)),
            )
            .await
            .unwrap();
    }
    storage.start();
    let scalar = |sql: String| {
        String::from_utf8(storage.sql(&sql))
            .unwrap()
            .trim()
            .parse::<usize>()
            .unwrap()
    };
    let db = &storage.database;
    storage
        .wait("dead-letter consumer did not recover", 30, || {
            scalar(format!(
                "SELECT uniqExact(raw_offset) FROM {db}.dead_letter_deliveries"
            )) == 3
        })
        .await;
    assert_eq!(
        scalar(format!(
            "SELECT count() FROM {db}.project_rejected_deliveries WHERE project_id = ''"
        )),
        0
    );
    assert_eq!(
        scalar(format!(
            "SELECT count() FROM (SELECT raw_topic,raw_partition,raw_offset FROM {db}.project_rejected_deliveries WHERE project_id = 'project-a' GROUP BY raw_topic,raw_partition,raw_offset)"
        )),
        1
    );
    assert_eq!(
        scalar(format!(
            "SELECT min(raw_offset) FROM {db}.project_rejected_deliveries WHERE project_id = 'project-b'"
        )),
        13
    );
    storage.close().await;
    assert!(
        admin
            .delete_topics(&[&topic], &AdminOptions::new())
            .await
            .unwrap()[0]
            .is_ok()
    );
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn new_group_starts_at_retained_earliest() {
    let storage = Storage::new(false, false).await;
    storage.publish(&fixture(&[])).await;
    storage.start();
    storage
        .wait("fresh group did not consume retained points", 30, || {
            storage.count(true) == 15
        })
        .await;
    storage
        .wait("fresh group did not commit retained points", 30, || {
            storage.checkpoint() == Offset::Offset(15)
        })
        .await;
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh short-retention topic permission"]
async fn naturally_expired_checkpoint_resumes_the_retained_suffix() {
    let storage = Storage::new(true, true).await;
    let body = fixture(&[]);
    storage.publish(&body).await;
    tokio::time::sleep(Duration::from_millis(1250)).await;
    storage.publish(&body).await;
    storage
        .wait("owned topic's first segment did not expire", 100, || {
            let (low, high) = storage
                .observer
                .fetch_watermarks(&storage.topic, 0, Duration::from_secs(2))
                .unwrap();
            low > 0 && low == high
        })
        .await;
    let first_retained = storage.publish(&body).await;
    storage.start();
    storage
        .wait("retained suffix did not become visible", 30, || {
            storage.count(true) == 15
        })
        .await;
    storage
        .wait("retained suffix checkpoint did not advance", 30, || {
            storage.checkpoint() == Offset::Offset(first_retained + 15)
        })
        .await;
    assert_eq!(storage.count(false), 15);
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and fresh logical fixture permission"]
async fn worker_outage_catches_up_current_schema_points_without_offset_loss() {
    let storage = Storage::new(true, false).await;
    let seed = decode(&fixture(&[])).remove(0);
    let outage = Instant::now();
    let count = 512;
    let mut payload_bytes = 0;
    for index in 0..count {
        let mut row = seed.clone();
        row.time_unix_milli += index as u64;
        let wire = packet(row).encode_length_delimited_to_vec();
        payload_bytes += wire.len();
        storage.publish_wire(&wire).await;
    }
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(storage.checkpoint(), Offset::Offset(0));
    assert_eq!(
        storage
            .observer
            .fetch_watermarks(&storage.topic, 0, Duration::from_secs(3))
            .unwrap(),
        (0, count as i64)
    );
    let outage_seconds = outage.elapsed().as_secs_f64();
    let catchup = Instant::now();
    storage.start();
    storage
        .wait("outage backlog did not become fully visible", 30, || {
            storage.count(true) == count
        })
        .await;
    storage
        .wait("outage backlog checkpoint did not catch up", 30, || {
            storage.checkpoint() == Offset::Offset(count as i64)
        })
        .await;
    let seconds = catchup.elapsed().as_secs_f64();
    assert_eq!(storage.count(false), count);
    eprintln!(
        "storage_catchup_complete samples={count} payload_bytes={payload_bytes} outage_seconds={outage_seconds:.3} catchup_seconds={seconds:.3} payload_bytes_per_second={:.0}",
        payload_bytes as f64 / seconds,
    );
    storage.close().await;
}

#[tokio::test]
#[ignore = "requires explicit reused Kafka/ClickHouse endpoints and finite prepared partition guard"]
async fn complete_records_have_finite_fanout_and_oversized_records_do_not_commit() {
    let bound: usize = setting("RECOUNT_STORAGE_TEST_OUTPUT_ROWS").parse().unwrap();
    assert!((1..=16384).contains(&bound));
    // Storage-only synthetic projections deliberately vary event days, not admission identity.
    let seed = decode(&fixture(&[]))
        .into_iter()
        .find(|p| p.resource_id == "sensor-a")
        .unwrap();
    {
        let storage = Storage::new(true, false).await;
        let guard =
            String::from_utf8(storage.sql(
                "SELECT value FROM system.settings WHERE name='max_partitions_per_insert_block'",
            ))
            .unwrap();
        assert_eq!(guard.trim(), bound.to_string());
        assert_eq!(String::from_utf8(storage.sql("SELECT value FROM system.settings WHERE name='throw_on_max_partitions_per_insert_block'")).unwrap().trim(), "1");
        // Points on many days are late, and the late table keeps each insert within the guard.
        storage.start_as(true);
        let count = bound + 1;
        for index in 0..count {
            let mut row = seed.clone();
            row.time_unix_milli += index as u64 * 86_400_000;
            row.event_day = (row.time_unix_milli / 86_400_000) as u32;
            row.sample_id = vec![index as u8; 32];
            storage
                .publish_wire(&projection::serialize(&packet(row)))
                .await;
        }
        storage
            .wait(
                "complete records coalesced beyond finite partition guard",
                30,
                || storage.count(false) == count,
            )
            .await;
        storage
            .wait("bounded records not acknowledged", 30, || {
                storage.checkpoint() == Offset::Offset(count as i64)
            })
            .await;
        let mut oversized = seed.clone();
        oversized.description = "x".repeat(2_097_153);
        let body = projection::serialize(&oversized);
        let error = storage
            .producer
            .send(
                FutureRecord::<(), _>::to(&storage.topic)
                    .partition(0)
                    .payload(&body),
                Timeout::After(Duration::from_secs(1)),
            )
            .await;
        assert!(error.is_err(), "oversized point was accepted");
        assert_eq!(
            storage
                .observer
                .fetch_watermarks(&storage.topic, 0, Duration::from_secs(3))
                .unwrap()
                .1,
            count as i64
        );
        assert_eq!(storage.checkpoint(), Offset::Offset(count as i64));
        assert_eq!(storage.count(false), count);
        storage.close().await;
    }
}

#[tokio::test]
#[ignore = "coordinator-only: requires exclusive immutable ClickHouse container restart authority"]
async fn unclean_restart_preserves_rows_and_owned_checkpoint_replay_preserves_identity() {
    assert_eq!(setting("RECOUNT_STORAGE_TEST_ALLOW_RESTART"), "1");
    let id = setting("RECOUNT_STORAGE_TEST_CONTAINER_ID");
    let project = setting("RECOUNT_STORAGE_TEST_COMPOSE_PROJECT");
    assert_eq!(id.len(), 64);
    assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));
    assert!(project.starts_with("recount-"));
    let identity = Command::new("docker").args([
        "inspect", "--type", "container", "--format",
        "{{.Id}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.State.Running}}",
        &id,
    ]).output().unwrap();
    assert!(identity.status.success());
    assert_eq!(
        String::from_utf8(identity.stdout).unwrap().trim(),
        format!("{id}|{project}|clickhouse|true")
    );
    struct Restart(String, bool);
    impl Drop for Restart {
        fn drop(&mut self) {
            if self.1 {
                let _ = Command::new("docker").args(["start", &self.0]).status();
            }
        }
    }
    let storage = Storage::new(true, false).await;
    storage.start();
    storage.publish(&fixture(&[])).await;
    storage
        .wait("initial rows missing", 30, || storage.count(true) == 15)
        .await;
    storage
        .wait("initial checkpoint missing", 30, || {
            storage.checkpoint() == Offset::Offset(15)
        })
        .await;
    let before = storage.sql(&format!("SELECT * FROM {}.metric_points FINAL ORDER BY series_id,stream_id,time_unix_milli FORMAT Protobuf SETTINGS format_schema='recount.proto:AnalyticalPoint',format_protobuf_use_autogenerated_schema=0", storage.database));
    let mut restart = Restart(id, true);
    assert!(
        Command::new("docker")
            .args(["kill", "--signal", "KILL", &restart.0])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("docker")
            .args(["start", &restart.0])
            .status()
            .unwrap()
            .success()
    );
    restart.1 = false;
    storage
        .wait("ClickHouse did not recover HTTP readiness", 60, || {
            Command::new("curl")
                .args([
                    "--silent",
                    "--fail",
                    "--max-time",
                    "1",
                    &format!(
                        "{}/ping",
                        setting("RECOUNT_CLICKHOUSE_TEST_URL").trim_end_matches('/')
                    ),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
        .await;
    assert_eq!(
        storage.count(true),
        15,
        "unclean restart lost acknowledged rows"
    );
    assert_eq!(storage.checkpoint(), Offset::Offset(15));
    storage.sql(&format!(
        "SYSTEM STOP MERGES {}.metric_points",
        storage.database
    ));
    storage.sql(&format!(
        "DETACH TABLE {}.ingest_metric_points SYNC",
        storage.database
    ));
    storage.sql(&format!(
        "DETACH TABLE {}.normalized_kafka SYNC",
        storage.database
    ));
    storage
        .wait(
            "owned group did not become inactive; no rewind attempted",
            90,
            || {
                storage
                    .observer
                    .fetch_group_list(Some(&storage.group), Duration::from_secs(2))
                    .unwrap()
                    .groups()
                    .iter()
                    .any(|g| g.state() == "Empty")
            },
        )
        .await;
    let mut offsets = TopicPartitionList::new();
    offsets
        .add_partition_offset(&storage.topic, 0, Offset::Offset(0))
        .unwrap();
    storage.observer.commit(&offsets, CommitMode::Sync).unwrap();
    assert_eq!(storage.checkpoint(), Offset::Offset(0));
    let physical = storage.count(false);
    // Other views on the Kafka table consume as soon as it attaches; the points view
    // must already be attached, or the replay commits past its rows.
    storage.sql(&format!(
        "ATTACH TABLE {}.ingest_metric_points",
        storage.database
    ));
    storage.sql(&format!(
        "ATTACH TABLE {}.normalized_kafka",
        storage.database
    ));
    storage
        .wait(
            "owned checkpoint replay did not store physical rows",
            30,
            || storage.count(false) >= physical + 15,
        )
        .await;
    storage
        .wait("replayed checkpoint missing", 30, || {
            storage.checkpoint() == Offset::Offset(15)
        })
        .await;
    let after = storage.sql(&format!("SELECT * FROM {}.metric_points FINAL ORDER BY series_id,stream_id,time_unix_milli FORMAT Protobuf SETTINGS format_schema='recount.proto:AnalyticalPoint',format_protobuf_use_autogenerated_schema=0", storage.database));
    assert_eq!(
        after, before,
        "offset replay changed logical sample identities/values"
    );
    storage.close().await;
}

#[tokio::test]
#[ignore = "coordinator-only: initialized image startup fault requires exclusive container/data/schema authority"]
async fn invalid_initialized_image_start_cannot_change_files_or_acknowledge_pending_input() {
    assert_eq!(setting("RECOUNT_STORAGE_TEST_ALLOW_RESTART"), "1");
    assert_eq!(setting("RECOUNT_STORAGE_TEST_SYNTHETIC_ALLOCATION"), "1");
    let id = setting("RECOUNT_STORAGE_TEST_CONTAINER_ID");
    let project = setting("RECOUNT_STORAGE_TEST_COMPOSE_PROJECT");
    assert_eq!(id.len(), 64);
    assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));
    let inspect = |format: &str| {
        let result = Command::new("docker")
            .args(["inspect", "--type", "container", "--format", format, &id])
            .output()
            .unwrap();
        assert!(result.status.success());
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    assert_eq!(
        inspect(
            "{{.Id}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.State.Running}}"
        ),
        format!("{id}|{project}|clickhouse|true")
    );
    let image = inspect("{{.Image}}");
    assert!(image.starts_with("sha256:"));
    let network = setting("RECOUNT_STORAGE_TEST_NETWORK");
    assert!(
        network
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    );
    assert!(
        !inspect(&format!(
            "{{{{(index .NetworkSettings.Networks \"{network}\").NetworkID}}}}"
        ))
        .is_empty()
    );
    let entrypoint = inspect("{{range .Config.Entrypoint}}{{println .}}{{end}}")
        .lines()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let command = inspect("{{range .Config.Cmd}}{{println .}}{{end}}")
        .lines()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let environment = inspect("{{range .Config.Env}}{{println .}}{{end}}")
        .lines()
        .map(|line| {
            // Compose records a declared but unset variable as its bare name.
            let (key, value) = match line.split_once('=') {
                Some((key, value)) => (key, Some(value.to_owned())),
                None => (line, None),
            };
            assert!(key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
            (key.to_owned(), value)
        })
        .collect::<Vec<_>>();
    assert!(
        !entrypoint.is_empty(),
        "configured startup entrypoint required"
    );
    let mount = inspect(
        "{{range .Mounts}}{{if eq .Destination \"/var/lib/clickhouse\"}}{{.Type}}|{{if eq .Type \"volume\"}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}",
    );
    let (kind, source) = mount.split_once('|').unwrap();
    assert!(matches!(kind, "volume" | "bind"));
    assert!(!source.contains([',', '\n']));
    let storage = Storage::new(true, false).await;
    storage.start();
    let body = fixture(&[]);
    storage.publish(&body).await;
    storage
        .wait("initial samples missing", 30, || storage.count(true) == 15)
        .await;
    storage
        .wait("initial checkpoint missing", 30, || {
            storage.checkpoint() == Offset::Offset(15)
        })
        .await;
    let sentinel_query = format!(
        "SELECT * FROM {}.untouched ORDER BY series_id,stream_id,time_unix_milli FORMAT Protobuf SETTINGS format_schema='recount.proto:AnalyticalPoint',format_protobuf_use_autogenerated_schema=0",
        storage.database
    );
    storage.sql(&format!(
        "CREATE TABLE {}.untouched AS {}.metric_points",
        storage.database, storage.database
    ));
    storage.sql(&format!(
        "INSERT INTO {}.untouched SELECT * FROM {}.metric_points FINAL",
        storage.database, storage.database
    ));
    let sentinel = storage.sql(&sentinel_query);
    let path = String::from_utf8(storage.sql(&format!("SELECT data_paths[1] FROM system.tables WHERE database='{}' AND name='metric_points' FORMAT TSVRaw", storage.database))).unwrap().trim().to_owned();
    assert!(path.starts_with("/var/lib/clickhouse/store/") && !path.contains(['\n', '\0']));
    let directory = std::env::temp_dir().join(format!("{}-invalid-schema", storage.database));
    assert!(!directory.exists());
    assert!(
        Command::new("cp")
            .args([
                "-R",
                &setting("RECOUNT_SCHEMA_DIRECTORY"),
                directory.to_str().unwrap()
            ])
            .status()
            .unwrap()
            .success()
    );
    std::fs::OpenOptions::new()
        .append(true)
        .open(directory.join("schemas/recount.proto"))
        .unwrap()
        .write_all(b"\n// synthetic altered schema\n")
        .unwrap();
    struct Restore(String, PathBuf, PathBuf);
    impl Drop for Restore {
        fn drop(&mut self) {
            let _ = Command::new("docker").args(["start", &self.0]).status();
            let _ = std::fs::remove_dir_all(&self.1);
            let _ = std::fs::remove_file(&self.2);
        }
    }
    let verifier =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../infra/clickhouse/verify-schema.sh");
    let trace_verifier = directory.with_extension("verify.sh");
    std::fs::write(
        &trace_verifier,
        format!("set -x\n{}", std::fs::read_to_string(verifier).unwrap()),
    )
    .unwrap();
    let verifier_path = setting("RECOUNT_STORAGE_TEST_VERIFIER_PATH");
    assert!(verifier_path.starts_with('/') && !verifier_path.contains([',', '\n']));
    let restore = Restore(id.clone(), directory.clone(), trace_verifier.clone());
    assert!(
        Command::new("docker")
            .args(["stop", "--time", "60", &id])
            .status()
            .unwrap()
            .success()
    );
    let files = || {
        let result = Command::new("docker")
            .args([
                "run",
                "--rm",
                "--network",
                "none",
                "--read-only",
                "--memory",
                "64m",
                "--pids-limit",
                "32",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "--user",
                "101:101",
                "--mount",
                &format!("type={kind},src={source},dst=/var/lib/clickhouse,readonly"),
                "--entrypoint",
                "find",
                &image,
                &path,
                "-type",
                "f",
                "-exec",
                "sha256sum",
                "{}",
                "+",
            ])
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let mut lines = String::from_utf8(result.stdout)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        lines.sort();
        assert!(!lines.is_empty(), "initialized target has no stored files");
        lines
    };
    let before = files();
    storage.publish(&fixture(&["--ordinary-new"])).await;
    let failed_name = format!("{}-invalid-start", storage.database);
    struct FailedContainer(String);
    impl Drop for FailedContainer {
        fn drop(&mut self) {
            let _ = Command::new("docker")
                .args(["rm", "--force", &self.0])
                .output();
        }
    }
    let failed_container = FailedContainer(failed_name.clone());
    // Reproduce configured argv; inserting a verifier call here would hide a lost startup guard.
    let mut launch = Command::new("docker");
    launch.args([
        "run",
        "--detach",
        "--name",
        &failed_name,
        "--network",
        &network,
        "--read-only",
        "--memory",
        "1536m",
        "--memory-swap",
        "1536m",
        "--cpus",
        "1",
        "--pids-limit",
        "64",
        "--cap-drop",
        "ALL",
        // Root reads ClickHouse's owner-only metadata like the configured service does.
        "--cap-add",
        "DAC_READ_SEARCH",
        "--security-opt",
        "no-new-privileges",
        "--volumes-from",
        &id,
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=64m",
        "--mount",
        &format!(
            "type=bind,src={},dst=/etc/recount-schema,readonly",
            directory.display()
        ),
        "--mount",
        &format!(
            "type=bind,src={}/schemas,dst=/etc/clickhouse-server/format_schemas,readonly",
            directory.display()
        ),
        "--mount",
        &format!(
            "type=bind,src={},dst={verifier_path},readonly",
            trace_verifier.display()
        ),
        "--entrypoint",
        &entrypoint[0],
    ]);
    for (key, value) in &environment {
        launch.args(["--env", key]);
        match value {
            Some(value) => launch.env(key, value),
            None => launch.env_remove(key),
        };
    }
    let failed = launch
        .arg(&image)
        .args(&entrypoint[1..])
        .args(&command)
        .output()
        .unwrap();
    assert!(
        failed.status.success(),
        "could not launch owned startup fault container"
    );
    storage
        .wait(
            "invalid schema did not stop before server startup",
            15,
            || {
                let state = Command::new("docker")
                    .args([
                        "inspect",
                        "--format",
                        "{{.State.Running}}|{{.State.ExitCode}}",
                        &failed_name,
                    ])
                    .output()
                    .unwrap();
                assert!(state.status.success());
                let state = String::from_utf8(state.stdout).unwrap();
                if state.trim().starts_with("false|") {
                    assert_ne!(
                        state.trim(),
                        "false|0",
                        "invalid initialized image started successfully"
                    );
                    true
                } else {
                    let processes = Command::new("docker")
                        .args(["top", &failed_name, "-eo", "comm"])
                        .output()
                        .unwrap();
                    if processes.status.success() {
                        let processes = String::from_utf8_lossy(&processes.stdout);
                        assert!(
                            !processes
                                .lines()
                                .any(|line| line.trim().starts_with("clickhouse")),
                            "ClickHouse process started before checksum rejection: {processes}"
                        );
                    }
                    false
                }
            },
        )
        .await;
    let logs = Command::new("docker")
        .args(["logs", &failed_name])
        .output()
        .unwrap();
    let diagnostic = format!(
        "{}{}",
        String::from_utf8_lossy(&logs.stderr),
        String::from_utf8_lossy(&logs.stdout)
    );
    assert!(
        diagnostic.contains("sha256sum --check --status"),
        "failure was not the pre-server checksum guard: {diagnostic}"
    );
    for marker in [
        "Processing configuration file",
        "Starting ClickHouse",
        "Ready for connections",
        "Listening for http",
    ] {
        assert!(
            !diagnostic.contains(marker),
            "server started before checksum rejection: {diagnostic}"
        );
    }
    assert_eq!(
        files(),
        before,
        "invalid startup modified stored target files"
    );
    assert_eq!(
        storage.checkpoint(),
        Offset::Offset(15),
        "invalid startup acknowledged pending input"
    );
    drop(failed_container);
    drop(restore);
    storage
        .wait("valid image did not regain HTTP readiness", 60, || {
            Command::new("curl")
                .args([
                    "--silent",
                    "--fail",
                    "--max-time",
                    "1",
                    &format!(
                        "{}/ping",
                        setting("RECOUNT_CLICKHOUSE_TEST_URL").trim_end_matches('/')
                    ),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
        .await;
    storage
        .wait("pending new unique samples were lost", 30, || {
            storage.count(true) == 19
        })
        .await;
    storage
        .wait("recovered input not acknowledged", 30, || {
            storage.checkpoint() == Offset::Offset(19)
        })
        .await;
    assert_eq!(
        storage.sql(&sentinel_query),
        sentinel,
        "unrelated fixture changed during failed initialized startup"
    );
    storage.close().await;
}
