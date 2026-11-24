import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AnalyticsQuery, Interval } from "../../src/analytics/contracts";
import { INTERVALS } from "../../src/analytics/contracts";
import { runQuery } from "../../src/analytics/runner.server";
import { createPointFixture, from, insertPoints, ms } from "./fixture";

let fixture: Awaited<ReturnType<typeof createPointFixture>>;
beforeAll(async () => {
	fixture = await createPointFixture();
});
afterAll(async () => {
	await fixture?.close();
});

const project = randomUUID();
const RANGE_SECONDS = 1800;
const range = {
	from: from.toISOString(),
	to: new Date(from.getTime() + RANGE_SECONDS * 1000).toISOString(),
};

async function point(
	metric: "counter" | "gauge",
	node: string,
	stream: string,
	at: number,
	value: number,
) {
	await fixture.client.command({
		query: insertPoints(
			metric === "counter"
				? {
						metric_name: "'recount.node.cpu.time'",
						metric_kind: "toUInt8(2)",
						temporality: "toUInt8(2)",
						monotonic: "CAST(1, 'Nullable(UInt8)')",
						unit: "'s'",
						int_value: "CAST(NULL, 'Nullable(Int64)')",
						double_value: "CAST({double:String}, 'Nullable(Float64)')",
					}
				: {
						metric_name: "'recount.node.memory.total'",
						metric_kind: "toUInt8(1)",
						int_value: "CAST(NULL, 'Nullable(Int64)')",
						double_value: "CAST({double:String}, 'Nullable(Float64)')",
					},
		),
		query_params: {
			project,
			source: node,
			host: node,
			time: (ms + BigInt(at) * 1000n).toString(),
			integer: null as unknown as string,
			double: String(value),
			sample: `${stream}/${at}`,
			stream,
			epoch: "epoch",
		},
	});
}

// [node, stream, second, value]; inserted in order, each in its own part.
const COUNTER: [string, string, number, number][] = [
	["a", "a-boot1", 0, 10],
	["a", "a-boot1", 20, 15],
	["a", "a-boot1", 59, 30],
	// On a bucket boundary for every interval that divides 60 s.
	["a", "a-boot1", 60, 30],
	["a", "a-boot1", 61, 31],
	["a", "a-boot1", 125, 50],
	// A gap of several buckets before the next point.
	["a", "a-boot1", 400, 90],
	["a", "a-boot1", 401, 95],
	// A restart: a new stream at a lower value.
	["a", "a-boot2", 430, 2],
	["a", "a-boot2", 470, 12],
	["a", "a-boot2", 900, 20],
	["a", "a-boot2", 1799, 21.5],
	["b", "b-boot1", 30, 100],
	["b", "b-boot1", 90, 160],
	["b", "b-boot1", 150, 220],
	["b", "b-boot1", 210, 230],
	["b", "b-boot1", 590, 300],
	["b", "b-boot1", 1200, 310],
];
// Redelivered samples, identical to the first delivery, and a late point.
const REPEATED: [string, string, number, number][] = [
	["a", "a-boot1", 20, 15],
	["a", "a-boot1", 61, 31],
	["b", "b-boot1", 150, 220],
	["a", "a-boot1", 90, 40],
];
const GAUGE: [string, string, number, number][] = [
	["a", "a-mem", 5, 7],
	["a", "a-mem", 65, 3],
	["a", "a-mem", 66, 9],
	["a", "a-mem", 400, 4],
	["b", "b-mem", 10, 12],
	["b", "b-mem", 700, 1],
];

beforeAll(async () => {
	for (const entry of [...COUNTER, ...REPEATED])
		await point("counter", ...entry);
	for (const entry of [...GAUGE, GAUGE[1], GAUGE[4]])
		await point("gauge", ...entry);
});

/**
 * The previous query shape: positive differences over every deduplicated point of a
 * stream, each attributed to the later point's bucket.
 */
async function windowedIncrease(step: number) {
	const result = await fixture.client.query({
		query: `SELECT source_id AS node, toString(bucket) AS bucket, sum(greatest(d, 0)) AS value
FROM (
  SELECT s.source_id, intDiv(p.time_unix_milli, {step:UInt64}) * {step:UInt64} AS bucket,
    p.double_value - lagInFrame(p.double_value) OVER w AS d, row_number() OVER w AS n
  FROM (SELECT * FROM metric_points FINAL WHERE project_id = {project:String}
    AND metric_name = 'recount.node.cpu.time'
    AND time_unix_milli >= {from:UInt64} AND time_unix_milli < {to:UInt64}) AS p
  INNER JOIN (SELECT series_id, any(source_id) AS source_id FROM metric_series FINAL
    WHERE project_id = {project:String} GROUP BY series_id) AS s USING (series_id)
  WINDOW w AS (PARTITION BY p.stream_id ORDER BY p.time_unix_milli, p.series_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
)
WHERE n > 1 GROUP BY node, bucket ORDER BY node, bucket`,
		query_params: {
			project,
			step: step * 1000,
			from: ms.toString(),
			to: (ms + BigInt(RANGE_SECONDS) * 1000n).toString(),
		},
		format: "JSONEachRow",
	});
	return (await result.json<{ node: string; bucket: string; value: number }>())
		.map((row) => `${row.node}@${row.bucket}=${row.value}`)
		.sort();
}

function byNodeAndBucket(result: Awaited<ReturnType<typeof runQuery>>) {
	return result.series
		.flatMap((series) =>
			series.points
				.filter((point) => point.value !== null)
				.map((point) => `${series.group[0]}@${point.bucketMs}=${point.value}`),
		)
		.sort();
}

const run = (query: Omit<AnalyticsQuery, "range">) =>
	runQuery(project, { range, ...query }, undefined, fixture.reader);

const increase = {
	name: "cpu",
	metric: "recount.node.cpu.time",
	calculation: "increase" as const,
	combine: "sum" as const,
};

for (const interval of ["10s", "1m", "5m", "15m", "1h"] as Interval[])
	test(`counter increases per ${interval} match the windowed query`, async () => {
		const result = await run({
			shape: "timeseries",
			interval,
			measures: [increase],
			groupBy: ["node"],
		});
		const expected = await windowedIncrease(INTERVALS[interval]);
		expect(expected.length).toBeGreaterThan(0);
		expect(byNodeAndBucket(result)).toEqual(expected);
	});

test("a counter's table total matches the windowed query over the range", async () => {
	const result = await run({
		shape: "table",
		measures: [increase],
		groupBy: ["node"],
	});
	expect(
		result.series
			.map((series) => [series.group[0], series.points[0].value])
			.sort(),
	).toEqual(
		(await windowedIncrease(RANGE_SECONDS)).map((entry) => {
			const [node, value] = entry.split(/@\d+=/);
			return [node, Number(value)];
		}),
	);
});

test("gauge extremes and last values ignore redelivered samples", async () => {
	const values = async (calculation: "min" | "max" | "last" | "avg") =>
		Object.fromEntries(
			(
				await run({
					shape: "table",
					measures: [
						{
							name: "memory",
							metric: "recount.node.memory.total",
							calculation,
							combine: "sum",
						},
					],
					groupBy: ["node"],
				})
			).series.map((series) => [series.group[0], series.points[0].value]),
		);
	expect(await values("min")).toEqual({ a: 3, b: 1 });
	expect(await values("max")).toEqual({ a: 9, b: 12 });
	expect(await values("last")).toEqual({ a: 4, b: 1 });
	// Averages still deduplicate: the repeated 3 and 12 count once.
	expect(await values("avg")).toEqual({ a: 23 / 4, b: 13 / 2 });
});
