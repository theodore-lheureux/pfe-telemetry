# ClickHouse Kafka input formats

Narrow Protobuf reduced ClickHouse CPU by 26% in the local replay without changing the stored point fields. Start there: it keeps the existing framing, and neither RowBinary nor large Native blocks showed a clear enough advantage to justify a format switch. Measure the separate series and delivery paths before estimating the end-to-end savings on Oracle.

## Replay design

The replay compares six encodings of 13,896,000 points from the [collector fixture](../tooling/load/fixtures/collector.json): 40 nodes, 300 exports per node, and 1,158 points per export. Node IDs, resource bindings, boot and epoch markers, timestamps, and scalar values vary. The fixture has one event day. The offline Rust generator runs retained validation and the real normalizer packer, including the acknowledged series metadata cache with its 60-second refresh. It uses the resulting packets for A and decodes those same packets to produce B–E.

| Variant | Input to the Kafka table                                                                   | Materialized views                                    |
| ------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| A       | Current packed `AnalyticalPoint` Protobuf                                                  | Points, series and deliveries                         |
| B       | Length-delimited Protobuf with only `metric_points` fields                                 | Points, pass-through                                  |
| C       | RowBinary with the same fields as B                                                        | Points, pass-through                                  |
| D       | One Native block per Kafka message, using the same packet boundaries as B and C            | Points, pass-through                                  |
| D2      | One Native block per Kafka message, coalescing to roughly 1,500 rows within each partition | Points, pass-through                                  |
| E       | D without `continuity`, `resource_continuity`, or `point_continuity`                       | Points, pass-through; target columns receive defaults |

All six variants keep `metric_points` unchanged. The DDL comes from `recount-schema-export` (`metric-schema.sql` and `expected-columns.tsv`), including `ReplacingMergeTree(received_unix_nano)`, the event-day partition, sorting key, codecs, and merge and insert settings. The recent Kafka reader uses three consumers, one thread per consumer, 16 messages per poll at most, a 100 ms poll timeout, a 4 s flush, and a 98,304-row block target.

The replay uses the existing local OrbStack Compose stack: ClickHouse 26.8.34.13 with a two-CPU, 4 GiB container limit and Kafka 4.3.1. Each run preloads a fresh three-partition topic with Zstd level 3, then attaches the views to start consumption against a backlog. The order is A, B, C, D, D2, E, then the reverse. Each run uses a fresh group and recreates only the disposable database and topic. The shipped Protobuf source files are unchanged; the experiment provides uniquely named schema files through the host side of ClickHouse's read-only schema mount and removes them afterward. The Oracle CPU quota, storage, and workload are different; the measured savings are not an Oracle capacity forecast.

The local stack retained its 4 MiB librdkafka queue and 2 MiB fetch setting. The broker defaults to 128 MiB of retention per partition. The first full preload lost records to this cap and was discarded. The benchmark topics override `retention.bytes` to `-1` and use 24-hour time retention; the harness verifies that every partition starts at offset zero and ends at the expected message count before attaching the views.

## Measurements

Values are means of two runs except where both runs are shown. View and merge CPU use the same CPU-s per 1,000 points unit as the cgroup total.

| Variant | Cgroup CPU, both runs | Mean CPU | Points/s at saturation | Raw B/point | Zstd B/point | View CPU | Merge CPU in window |
| ------- | --------------------: | -------: | ---------------------: | ----------: | -----------: | -------: | ------------------: |
| A       |     0.00789 / 0.00868 |  0.00829 |                 42,816 |       443.8 |         68.9 |  0.00196 |             0.00189 |
| B       |     0.00619 / 0.00613 |  0.00616 |                 51,224 |       266.6 |         57.3 |  0.00156 |             0.00154 |
| C       |     0.00612 / 0.00558 |  0.00585 |                 52,205 |       341.1 |         56.9 |  0.00154 |             0.00154 |
| D       |     0.00778 / 0.00675 |  0.00726 |                 45,530 |       463.6 |         60.0 |  0.00167 |             0.00173 |
| D2      |     0.00597 / 0.00595 |  0.00596 |                 49,127 |       450.6 |         56.6 |  0.00161 |             0.00158 |
| E       |     0.00453 / 0.00487 |  0.00470 |                 57,730 |       262.3 |         52.8 |  0.00114 |             0.00120 |

All 12 measured runs committed the full backlog without consumer errors and passed the point fingerprint check. The Kafka table was configured for three consumers, but in every run only two reported reading messages; one handled two partitions and one handled the third. These rates describe that observed assignment, not three evenly loaded consumers.

- **ClickHouse CPU:** container cgroup `usage_usec` from just before enabling ingestion by attaching views to the observation that all three committed offsets have reached the end of their topics. This brackets insertion, including startup and the final commit; it is not a direct timer on the first and last inserts. It includes all ClickHouse processes in the container, so background load is not subtracted.
- **Saturation:** change in committed point count per second between the samples crossing 10% and 90% of the replay. The harness translates offsets to cumulative rows using each message's row count.
- **Bytes:** serialized message values before compression and compressed Kafka log sizes from `kafka-log-dirs`. The latter includes record batch overhead and approximates Kafka wire bytes; it excludes Fetch/Produce protocol and network overhead.
- **Views and merges:** sums of `UserTimeMicroseconds` and `SystemTimeMicroseconds` in `system.query_views_log` and in the benchmark database's `MergeParts` events in `system.part_log`. A materialized view's CPU includes writing its target. Completed merge events in the ingestion window can overlap the cgroup total; a merge still in progress at the cutoff cannot be apportioned from the logs.
- **Correctness:** compare final row counts and order-independent fingerprints (sum and XOR of row hashes) over all target fields for A–D2 and the retained fields for E. This check and the log queries run outside the cgroup interval.

## What changed the cost

- **A → B: narrower input and fewer views.** ClickHouse saved 0.00213 CPU-s per 1,000 points. The series and delivery views accounted for 0.00042 CPU-s per 1,000 points in A; the point view cost was nearly unchanged. B also used 0.00035 less merge CPU in the measurement window. The remaining difference is not a parser-only measurement: it includes Kafka reads, decompression, parsing, and other container work.
- **B → C: similar cost.** RowBinary was 5% lower on mean ClickHouse CPU, but the slow RowBinary run was almost identical to the faster Protobuf run. Compressed size differed by less than 1%. That is not enough evidence to trade field-tagged messages for a positional format.
- **B → D → D2: message size matters.** At the same 108 rows per message, Native used 18% more CPU and 74% more uncompressed bytes than narrow Protobuf. Raising the Native block to 1,551 rows per message saved 18% versus small-block Native and brought CPU within about 3% of narrow Protobuf. Larger blocks closed most of the CPU gap but not the raw size gap, and saturation throughput remained below B.
- **D → E: continuity remains expensive.** Removing continuity saved 35% of ClickHouse CPU, 201 raw bytes per point, and 7.2 compressed bytes per point. This includes the cost of writing and merging the data, not just parsing it. E discards continuity evidence; it is an upper bound for this omission, not a measured result for a lossless reference.

D and D2 average 108 and 1,551 rows per message, respectively. The Native names and types take about 1.5 KB per message: approximately 13.9 bytes per point for D and 1.0 for D2. Those headers explain almost all of the difference in _uncompressed size_ between these two variants, not necessarily the CPU difference. Larger messages also change how often ClickHouse constructs columns, joins blocks, and commits offsets.

An illustrative two-point fit to the D and D2 cgroup means gives about 152 µs per message and 5.86 µs per row, if the row cost is assumed constant. That assigns about 1.40 µs per row to the message term in D and 0.10 µs in D2. The fit includes differences in merge work and background load, so it does not measure header parsing or column allocation in isolation.

The earlier local replay (`native-vs-protobuf-earlier.md`, in the Oracle experiment notes) found that Protobuf used about 5% less CPU and 17% fewer uncompressed bytes than Native. That test used 600,000 points, about 90 rows per message, a 32,768-row insert target, and the old 51-field schema with four nested attribute arrays. D versus B is the closer format-only comparison here. D2 versus D changes message size on the same schema. E versus D keeps the small messages but removes the continuity columns, including both nested arrays. None of these comparisons isolates the allocation cost of `Nullable` from the cost of reading or writing its values.

## Encoder cost

The release-mode Rust generator used mimalloc and timed only serialization into reused buffers with a thread CPU clock. It measured the whole 13.9 million-point corpus. The Protobuf encoder wrote known fields directly with `prost` primitives and emitted one length prefix per row. RowBinary wrote fields in table order; Native wrote each named, typed column across the packet. All three derived `value_kind` and `statistics_present` from the point. The measurement excludes normalizer projection and packing, Kafka compression and publication, and the buffering a production Native encoder would need to build larger blocks.

| Encoder                      | CPU-s/1,000 points |
| ---------------------------- | -----------------: |
| B: Protobuf                  |           0.000102 |
| C: RowBinary                 |           0.000068 |
| D: Native                    |           0.000127 |
| E: Native without continuity |           0.000036 |

## Framing and schema constraints

- RowBinary messages contain complete rows concatenated without a per-row length or column headers. Native messages contain one complete block, including column names and types. Neither format needed a Kafka message delimiter. All variants used the same 2 MiB topic cap; the largest D2 block was 733,520 bytes and 1,627 rows. A production batcher needs a byte cap as well as a row cap.
- `kafka_max_block_size` is not a Kafka message or Native block size. [ClickHouse's Kafka source](https://github.com/ClickHouse/ClickHouse/blob/v26.8.34.13-lts/src/Storages/Kafka/KafkaSource.cpp) parses whole messages and checks its accumulated row count afterward, so a message can carry it past the target. The 16-message poll limit and the 4-second flush can also affect the blocks the materialized views receive. Neither RowBinary nor Native required changing these settings.
- RowBinary is positional. Reordering columns or changing a type without coordinating the writer and reader can misread or reject retained messages. Native includes names and types, but this test did not establish compatibility for type changes, changed nested tuples, or mixed producer versions. Protobuf offers field tags and absent fields; the SQL mapping and defaults still need validation.
- ClickHouse's schema directory is mounted read-only. Inline Protobuf schema loading also failed because ClickHouse tried to create `__cache__` there. Using uniquely named schema files in the host-side mount worked without changing server configuration.
