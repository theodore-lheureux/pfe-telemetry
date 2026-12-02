# Metric streams trial

The core split keeps project IDs as strings: a local replay cannot prove that every active project and retained raw record uses a canonical UUID. Metric names, distribution fields and exemplars stay on points.

The normalizer builds narrow point rows and shares prepared series and stream evidence within each metric's observations. Routing still uses the original 32-byte stream digest; the point key uses its first 16 bytes. The stream table aggregates the minimum and maximum full digest so a collision remains detectable after merges. The cutover guard must pass before exposing matching readers. Continuity queries join only visible stream rows; missing metadata cannot satisfy `not_exists`. Per-point ordinals restore the original attribute order in the inspector.

| Local collector replay                         | Wide continuity | Stream table |
| ---------------------------------------------- | --------------: | -----------: |
| Point raw data B/point                         |          426.14 |       195.50 |
| Point compressed data B/point                  |            8.24 |         5.10 |
| All metric tables, disk B/point                |           12.59 |        16.19 |
| Packed Protobuf B/point                        |          361.34 |       264.68 |
| Whole-stream ZSTD proxy B/point                |           61.85 |        49.74 |
| Preparation CPU-s per 1,000 points             |         0.00478 |      0.00465 |
| ClickHouse insert CPU-s                        |            2.63 |         3.73 |
| ClickHouse merge CPU-s, successful part events |            1.15 |         0.99 |
| Processes tile p95, ms                         |            2.55 |         2.57 |
| Disk rate tile p95, ms                         |            4.79 |         4.03 |
| CPU rate tile p95, ms                          |            3.65 |         2.82 |

Preparation and wire measurements cover 3,335,040 points from 24 sources over 120 simulated seconds using the [collector fixture](../tooling/load/fixtures/collector.json), distinct raw receipts and 60-second caches. CPU includes offline packing and file I/O, not Kafka client CPU. The preparation baseline was the cached replay before the separately shipped in-place extraction optimization; the small difference is not evidence of a speedup over current main. The ZSTD measurement is a proxy, not broker log bytes.

Storage and query results cover the same first 416,000 points in 52 blocks through the actual projection views with a `Null` input. Both point schemas used the shipping timestamp codecs. Identities (with the old digest truncated for comparison) and value checksums matched. The SQL tile probes use 20 measured warm queries per variant and exercise the scalar path without the optional stream join. The single insert/merge comparison is directional. At this short horizon the new stream table costs more disk than the points save, and total insert CPU rose. Measure long-running live-like stream cardinality and continuity-filter p95 before shipping for throughput.

See the [metric-only cutover](../infra/oracle-stack/README.md#cut-over-to-split-metric-storage). This trial did not access Oracle.

## Steady-state follow-up

**Recommendation: don't ship the stream split as a normalizer throughput optimization.** It reduced ClickHouse CPU and total storage in the longer run, reversing the short run's regression, but increased CPU in the normalizer, the component that was already falling behind on Oracle. The ten-minute resend did not recover that CPU. Keep the existing normalizer and benchmark the 16-byte point key separately if pursuing a smaller change; preserve full-digest routing and a persistent collision guard.

The baseline was `17d2885`, including DoubleDelta, in-place marker extraction, the series cache and eight active slots. The candidate was `5e6c570`. The tuned build changed only the stream resend and matching reader bound from 60 to 600 seconds. Each ran sequentially through isolated local Kafka topics and ClickHouse 26.8.34.13 for 15 minutes at 24 sources × 1,158 points/s. All three consumed the same 21,600 distinct exports with source- and cycle-varying values from the k6 payload helper. Each drained to zero raw and packed lag and stored 25,012,800 points; neither candidate had a detected stream-prefix collision. This was a native Mac normalizer and local broker, not the Oracle quota or hardware.

### CPU and write rate

Score the last ten minutes of each paced feed. Normalize rows to 600 seconds of feed time and CPU to the points inserted in the corresponding log interval. The tuned run's ClickHouse wall clock jumped forward by about 171 seconds between two samples; its log interval spans 771 timestamp seconds, not 771 seconds of load. The tuned comparison is directional. Insert CPU is successful materialized-view CPU, excluding shared Kafka decode. Merge CPU includes successful background merges completed in the interval, which may include parts from warm-up. Normalizer CPU includes parsing, packing, compression and Kafka I/O.

| Variant        | Table      | Inserted rows/s | Insert CPU-s/M points | Merge CPU-s/M points |
| -------------- | ---------- | --------------: | --------------------: | -------------------: |
| Main           | Points     |          27,769 |                 2.005 |                2.508 |
| Main           | Series     |           3,375 |                 0.421 |                0.287 |
| Main           | Deliveries |              24 |                 0.055 |                0.193 |
| Streams, 60 s  | Points     |          27,768 |                 1.008 |                1.786 |
| Streams, 60 s  | Series     |           3,373 |                 0.379 |                0.277 |
| Streams, 60 s  | Streams    |           3,319 |                 0.252 |                0.085 |
| Streams, 60 s  | Deliveries |              24 |                 0.050 |                0.191 |
| Streams, 600 s | Points     |          27,851 |                 0.964 |                1.774 |
| Streams, 600 s | Series     |           3,414 |                 0.451 |                0.304 |
| Streams, 600 s | Streams    |           2,985 |                 0.229 |                0.068 |
| Streams, 600 s | Deliveries |              24 |                 0.096 |                0.200 |

| End-to-end run summary                |    Main | Streams, 60 s | Streams, 600 s |
| ------------------------------------- | ------: | ------------: | -------------: |
| Normalizer CPU-s/1k committed points  | 0.00582 |       0.00743 |        0.00744 |
| ClickHouse insert-view CPU-s/M points |    2.48 |          1.69 |           1.74 |
| ClickHouse merge CPU-s/M points       |    2.99 |          2.34 |           2.35 |

The normalizer used about **28% more CPU per point** with either stream variant. The 600-second resend reduced stream writes by only about **10%** versus 60 seconds. It still incurs the full digest and marker work, and cache misses, event-time jumps and new streams can all force emission. The run did not isolate those causes. The stream view and merges cost about 0.34 CPU-s/M points at 60 seconds, less than the corresponding point-table savings. Granularity, merge budget and stream codecs were not varied independently; this evidence does not justify tuning them before addressing normalizer CPU.

### Settled bytes

These sizes use all 25,012,800 points after the feed drained and no merges were running. Raw and compressed figures are active-part data bytes per retained point; disk totals include marks and indexes. No all-history rewrite was forced.

| Table          | Main raw / compressed | Streams, 60 s raw / compressed | Streams, 600 s raw / compressed |
| -------------- | --------------------: | -----------------------------: | ------------------------------: |
| Points         |        426.16 / 5.362 |                 195.51 / 4.257 |                  195.51 / 4.111 |
| Series         |          2.32 / 0.121 |                   2.20 / 0.114 |                    1.93 / 0.099 |
| Streams        |                     — |                   0.52 / 0.151 |                    0.51 / 0.148 |
| Deliveries     |          1.20 / 0.072 |                   1.20 / 0.072 |                    1.20 / 0.072 |
| **Total data** |    **429.68 / 5.554** |             **199.43 / 4.594** |              **199.15 / 4.430** |
| **Total disk** |             **5.670** |                      **4.674** |                       **4.512** |

The 60-second candidate saved about **18% settled disk** and **22% merge CPU**. Those savings do not offset the observed regression in the current bottleneck. The runs were paced rather than driven to saturation, so the replay does not establish a maximum throughput for either layout.
