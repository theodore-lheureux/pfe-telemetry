use std::collections::{BTreeMap, BTreeSet};

use opentelemetry_proto::tonic::metrics::v1::{Metric, NumberDataPoint, number_data_point::Value};
use recount_telemetry_validation::{catalogue, linux_adapter as adapter};

use super::Collector;
use crate::metrics::{Distribution, histogram, integer, string};

const GROUP_ATTRIBUTE: &str = "recount.process.distribution.group";
/// Linux's default `UID_MIN`: lower UIDs belong to system accounts.
const FIRST_LOGIN_UID: u32 = 1000;

/// `System` sorts first, so the group cap never folds it into overflow.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum GroupKey {
    /// System accounts outside a job share one group instead of one per daemon account.
    System,
    Process {
        uid: Option<u32>,
        job: Option<u32>,
    },
}

impl GroupKey {
    pub fn new(uid: Option<u32>, job: Option<u32>) -> Self {
        match (uid, job) {
            (Some(uid), None) if uid < FIRST_LOGIN_UID => Self::System,
            (uid, job) => Self::Process { uid, job },
        }
    }
}

pub(super) struct Groups {
    named: BTreeMap<GroupKey, Group>,
    other: Option<Group>,
}

impl Groups {
    pub fn new(keys: impl Iterator<Item = GroupKey>, limit: u32) -> Self {
        let limit = limit.max(1) as usize;
        let mut retained = BTreeSet::new();
        let mut overflow = false;
        // Retain the same keys regardless of procfs enumeration order, using bounded state.
        for key in keys {
            if retained.insert(key) && retained.len() > limit {
                retained.pop_last();
                overflow = true;
            }
        }
        if overflow {
            retained.pop_last();
        }
        Self {
            named: retained
                .into_iter()
                .map(|key| (key, Group::new()))
                .collect(),
            other: overflow.then(Group::new),
        }
    }

    pub fn for_key(&mut self, key: GroupKey) -> &mut Group {
        self.named
            .get_mut(&key)
            .or(self.other.as_mut())
            .expect("every sampled key has a group")
    }

    pub fn observation_counts(&self) -> [u64; 4] {
        let mut total = [0; 4];
        for group in self.named.values().chain(self.other.iter()) {
            for (total, distribution) in total.iter_mut().zip(&group.distributions) {
                *total += distribution.count();
            }
        }
        total
    }

    pub fn emit(
        self,
        collector: &mut Collector,
        time: u64,
        coverage: &mut Vec<NumberDataPoint>,
    ) -> Vec<Metric> {
        let mut points = [vec![], vec![], vec![]];
        let host = collector
            .host
            .iter()
            .find(|attr| attr.key == adapter::HOST_ID)
            .cloned();
        let groups = self
            .named
            .into_iter()
            .map(|(key, group)| (Some(key), group))
            .chain(self.other.map(|group| (None, group)));
        for (key, group) in groups {
            let mut attributes: Vec<_> = host.clone().into_iter().collect();
            match key {
                Some(GroupKey::Process { uid, job }) => {
                    attributes.extend(uid.map(|uid| integer(adapter::REAL_USER_ID, uid.into())));
                    attributes.extend(job.map(|job| integer(adapter::SLURM_JOB_ID, job.into())));
                }
                Some(GroupKey::System) => attributes.push(string(GROUP_ATTRIBUTE, "system")),
                None => {
                    attributes.push(string(GROUP_ATTRIBUTE, "other"));
                    let mut overflow = attributes.clone();
                    overflow.push(string("coverage", "group_overflow"));
                    coverage.push(collector.measurement_point(
                        Value::AsInt(group.processes as i64),
                        time,
                        0,
                        overflow,
                    ));
                }
            }
            let mut idle = attributes.clone();
            idle.push(string("coverage", "cpu_idle"));
            coverage.push(collector.measurement_point(
                Value::AsInt(group.idle as i64),
                time,
                0,
                idle,
            ));
            let [cpu, rss, read, write] = group.distributions;
            points[0].extend(cpu.finish(time, attributes.clone()));
            points[1].extend(rss.finish(time, attributes.clone()));
            for (distribution, direction) in [(read, "read"), (write, "write")] {
                let mut dimensions = attributes.clone();
                dimensions.push(string("disk.io.direction", direction));
                points[2].extend(distribution.finish(time, dimensions));
            }
        }
        [
            &catalogue::NODE_PROCESS_CPU_DISTRIBUTION,
            &catalogue::NODE_PROCESS_RSS_DISTRIBUTION,
            &catalogue::NODE_PROCESS_IO_DISTRIBUTION,
        ]
        .into_iter()
        .zip(points)
        .filter(|(_, points)| !points.is_empty())
        .map(|(definition, points)| {
            collector.cycle_points += points.len() as u64;
            histogram(definition, points)
        })
        .collect()
    }
}

pub(super) struct Group {
    distributions: [Distribution; 4],
    idle: u64,
    processes: u64,
}

impl Group {
    fn new() -> Self {
        let bytes = |exponents: std::ops::RangeInclusive<u32>| {
            std::iter::once(0.)
                .chain(exponents.map(|n| (1u64 << n) as f64))
                .collect()
        };
        Self {
            distributions: [
                Distribution::new(vec![
                    0., 0.01, 0.05, 0.1, 0.25, 0.5, 1., 2., 4., 8., 16., 32., 64.,
                ]),
                Distribution::new(bytes(20..=36)),
                Distribution::new(bytes(12..=31)),
                Distribution::new(bytes(12..=31)),
            ],
            idle: 0,
            processes: 0,
        }
    }

    pub fn observe(&mut self, cpu: Option<f64>, rss: Option<i64>, disk: [Option<f64>; 2]) {
        self.processes += 1;
        match cpu {
            Some(value) if value > 0.0 => self.distributions[0].observe(value),
            Some(_) => self.idle += 1,
            None => {}
        }
        for (distribution, value) in self.distributions[1..].iter_mut().zip([
            rss.map(|value| value as f64),
            disk[0],
            disk[1],
        ]) {
            if let Some(value) = value {
                distribution.observe(value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CollectorConfig, delivery::LossTracker};
    use opentelemetry_proto::tonic::metrics::v1::metric::Data;
    use std::time::Duration;

    /// A login user's key; `uid` is an offset from the first login UID.
    fn key(uid: u32, job: Option<u32>) -> GroupKey {
        GroupKey::new(Some(FIRST_LOGIN_UID + uid), job)
    }

    #[test]
    fn system_accounts_outside_jobs_share_one_group_that_survives_the_cap() {
        assert_eq!(GroupKey::new(Some(0), None), GroupKey::System);
        assert_eq!(GroupKey::new(Some(999), None), GroupKey::System);
        for (uid, job) in [
            (Some(0), Some(7)),
            (Some(FIRST_LOGIN_UID), None),
            (None, None),
        ] {
            assert_eq!(GroupKey::new(uid, job), GroupKey::Process { uid, job });
        }
        let keys = [key(1, None), GroupKey::new(Some(81), None), key(0, None)];
        let capped = Groups::new(keys.into_iter(), 2);
        assert_eq!(
            capped.named.keys().copied().collect::<Vec<_>>(),
            [GroupKey::System]
        );
        assert!(capped.other.is_some());
    }

    #[test]
    fn caps_total_groups_and_retains_the_same_keys_regardless_of_scan_order() {
        let keys = [key(2, Some(4)), key(1, Some(5)), key(1, None)];
        let full = Groups::new(keys.into_iter(), 3);
        assert_eq!(full.named.len(), 3);
        assert!(full.other.is_none());
        for scan in [keys, [keys[2], keys[0], keys[1]]] {
            let capped = Groups::new(scan.into_iter(), 2);
            assert_eq!(capped.named.keys().copied().collect::<Vec<_>>(), [keys[2]]);
            assert!(capped.other.is_some());
        }
        let singleton = Groups::new(keys.into_iter(), 1);
        assert!(singleton.named.is_empty());
        assert!(singleton.other.is_some());
    }

    #[test]
    fn emits_busy_buckets_idle_counts_and_all_overflow_observations() {
        let mut collector = Collector::new(
            CollectorConfig {
                interval: Duration::from_secs(1),
                host_id: Some("host".into()),
                namespace_id: Some("host".into()),
                host_visibility: true,
                tcp_rtt: false,
                process_detail: Default::default(),
                process_distribution_group_cap: 3,
            },
            LossTracker::default(),
        )
        .unwrap();
        let keys = [
            key(5, None),
            key(5, Some(7)),
            key(6, Some(7)),
            key(6, Some(8)),
        ];
        let mut groups = Groups::new(keys.into_iter(), 3);
        for (key, cpu) in keys.into_iter().zip([Some(0.), Some(0.5), None, Some(2.)]) {
            groups
                .for_key(key)
                .observe(cpu, Some(10), [Some(0.), Some(2.)]);
        }
        assert_eq!(groups.observation_counts(), [2, 4, 4, 4]);
        let mut coverage = Vec::new();
        let metrics = groups.emit(&mut collector, 1, &mut coverage);
        let Some(Data::Histogram(cpu)) = &metrics[0].data else {
            panic!("missing CPU distribution")
        };
        let [job, other] = cpu.data_points.as_slice() else {
            panic!("expected busy groups only")
        };
        assert_eq!(
            job.attributes,
            [
                string(adapter::HOST_ID, "host"),
                integer(adapter::REAL_USER_ID, 1005),
                integer(adapter::SLURM_JOB_ID, 7),
            ]
        );
        assert_eq!(
            other.attributes,
            [
                string(adapter::HOST_ID, "host"),
                string("recount.process.distribution.group", "other"),
            ]
        );
        assert_eq!(
            (job.count, other.count, job.sum, other.sum),
            (1, 1, Some(0.5), Some(2.))
        );
        let idle = &coverage[0];
        assert_eq!(idle.value, Some(Value::AsInt(1)));
        assert_eq!(
            idle.attributes,
            [
                string(adapter::HOST_ID, "host"),
                integer(adapter::REAL_USER_ID, 1005),
                string("coverage", "cpu_idle"),
            ]
        );
        assert!(coverage.iter().any(|point| {
            point.value == Some(Value::AsInt(2))
                && point
                    .attributes
                    .contains(&string("coverage", "group_overflow"))
        }));
    }
}
