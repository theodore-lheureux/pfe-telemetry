import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { capabilities } from "../../src/analytics/capabilities";
import type { AnalyticsQuery } from "../../src/analytics/contracts";
import {
	listAttributes,
	listAttributeValues,
	listMetrics,
} from "../../src/analytics/discovery.server";
import { runQuery } from "../../src/analytics/runner.server";
import { parseQuery } from "../../src/analytics/validation";
import { InputError } from "../../src/lib/input-error";
import {
	createPointFixture,
	from,
	insertPoints,
	ms,
	stringNode,
} from "./fixture";

let fixture: Awaited<ReturnType<typeof createPointFixture>>;
beforeAll(async () => {
	fixture = await createPointFixture();
});
afterAll(async () => {
	await fixture?.close();
});

const SECOND = 1_000n;
const range = {
	from: from.toISOString(),
	to: new Date(from.getTime() + 300_000).toISOString(),
};

async function gauge(project: string, node: string, at: bigint, value: number) {
	await fixture.client.command({
		query: insertPoints({
			metric_name: "'recount.node.memory.total'",
			metric_kind: "toUInt8(1)",
		}),
		query_params: {
			project,
			source: node,
			host: node,
			time: (ms + at * SECOND).toString(),
			integer: String(value),
			sample: randomUUID(),
			stream: `${node}/memory`,
			epoch: "epoch",
		},
	});
}

async function counter(
	project: string,
	node: string,
	at: bigint,
	value: number,
	options: { stream?: string; mode?: string } = {},
) {
	await fixture.client.command({
		query: insertPoints({
			metric_name: "'recount.node.cpu.time'",
			metric_kind: "toUInt8(2)",
			temporality: "toUInt8(2)",
			monotonic: "CAST(1, 'Nullable(UInt8)')",
			unit: "'s'",
			int_value: "CAST(NULL, 'Nullable(Int64)')",
			double_value: "CAST({double:String}, 'Nullable(Float64)')",
			point_attributes: `[${stringNode("/cpu.mode", "{mode:String}")}]`,
		}),
		query_params: {
			project,
			source: node,
			host: node,
			time: (ms + at * SECOND).toString(),
			integer: null as unknown as string,
			double: String(value),
			mode: options.mode ?? "user",
			sample: randomUUID(),
			stream: options.stream ?? `${node}/cpu/${options.mode ?? "user"}`,
			epoch: "epoch",
		},
	});
}

const run = (project: string, query: AnalyticsQuery) =>
	runQuery(project, query, undefined, fixture.reader);

async function rejection(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		if (error instanceof InputError) return error.reason;
		throw error;
	}
	throw new Error("Expected the query to be rejected");
}

test("gauges average per series, then combine per group and across groups", async () => {
	const project = randomUUID();
	await gauge(project, "node-a", 0n, 100);
	await gauge(project, "node-a", 30n, 300);
	await gauge(project, "node-b", 10n, 50);
	const measure = {
		name: "memory",
		metric: "recount.node.memory.total",
		calculation: "avg" as const,
		combine: "sum" as const,
	};
	const grouped = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [measure],
		groupBy: ["node"],
	});
	expect(grouped.measures[0].unit).toBe("By");
	expect(
		Object.fromEntries(
			grouped.series.map((series) => [series.group[0], series.points]),
		),
	).toEqual({
		"node-a": [{ bucketMs: from.getTime(), value: 200 }],
		"node-b": [{ bucketMs: from.getTime(), value: 50 }],
	});
	const total = await run(project, {
		shape: "table",
		range,
		measures: [measure],
	});
	expect(total.series).toEqual([
		{
			measure: "memory",
			group: [],
			points: [{ bucketMs: null, value: 250 }],
		},
	]);
});

test("a short point window keeps a series whose metadata has not been refreshed", async () => {
	const project = randomUUID();
	await gauge(project, "node-a", -45n, 100);
	await fixture.client.command({
		query: `INSERT INTO metric_points SELECT * REPLACE (
			{time:UInt64} AS time_unix_milli, toInt64(200) AS int_value)
			FROM metric_points WHERE project_id={project:String}`,
		query_params: { project, time: (ms + 10_000n).toString() },
	});
	const result = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [
			{
				name: "memory",
				metric: "recount.node.memory.total",
				calculation: "avg",
				combine: "sum",
			},
		],
	});
	expect(result.series[0]?.points[0]?.value).toBe(200);
});

test("sources combine by count and by exact percentiles", async () => {
	const project = randomUUID();
	for (const [node, value] of [
		["node-a", 10],
		["node-b", 20],
		["node-c", 30],
		["node-d", 100],
	] as const)
		await gauge(project, node, 0n, value);
	const total = (combine: AnalyticsQuery["measures"][number]["combine"]) =>
		run(project, {
			shape: "table",
			range,
			measures: [
				{
					name: "memory",
					metric: "recount.node.memory.total",
					calculation: "avg",
					combine,
				},
			],
		});
	const count = await total("count");
	expect(count.series[0].points[0].value).toBe(4);
	// A count has no unit, whatever the metric measures.
	expect(count.measures[0].unit).toBe("");
	// Percentiles are exact values from the sources, not interpolated.
	expect((await total("p50")).series[0].points[0].value).toBe(30);
	const p95 = await total("p95");
	expect(p95.series[0].points[0].value).toBe(100);
	// It reports how few sources it was taken over, so the page can warn about it.
	expect(p95.series[0].percentile).toEqual({ level: 0.95, values: 4 });
	expect((await total("avg")).series[0].percentile).toBeUndefined();
	expect((await total("min")).series[0].points[0].value).toBe(10);
});

const nodeInt = (key: string, value: number) =>
	`tuple('/${key}',toUInt8(3),NULL,toInt64(${value}),NULL,NULL,NULL)`;

async function histogram(
	project: string,
	node: string,
	bounds: number[],
	counts: number[],
	at = 0n,
	group?: { uid: number; job: number },
) {
	await fixture.client.command({
		query: insertPoints({
			metric_name: "'recount.node.process.cpu.utilization.distribution'",
			metric_kind: "toUInt8(3)",
			temporality: "toUInt8(1)",
			unit: "'1{busy_process}'",
			metric_metadata: `[${stringNode("/recount.analytics.coverage.metric", "'recount.collection.process.coverage'")},${stringNode("/recount.analytics.coverage.omitted", "'cpu_idle'")},${stringNode("/recount.analytics.coverage.mode", "'excluded'")}${group ? `,${stringNode("/recount.analytics.histogram.scan_partition", "'node'")}` : ""}]`,
			...(group && {
				point_attributes: `[${nodeInt("process.real_user.id", group.uid)},${nodeInt("recount.slurm.job.id", group.job)}]`,
			}),
			int_value: "CAST(NULL, 'Nullable(Int64)')",
			explicit_bounds: "{bounds:Array(Float64)}",
			bucket_counts: "{counts:Array(UInt64)}",
		}),
		query_params: {
			project,
			source: node,
			host: node,
			time: (ms + at * SECOND).toString(),
			integer: null as unknown as string,
			bounds,
			counts,
			sample: randomUUID(),
			stream: group ? `${node}/cpu/${group.uid}/${group.job}` : `${node}/cpu`,
			epoch: "epoch",
		},
	});
}

test("histogram percentiles pool counts on shared bounds, also for Other", async () => {
	const project = randomUUID();
	await histogram(project, "node-a", [0, 10, 20], [0, 1, 1, 0]);
	// A second scan in the same minute averages with the first: counts are per scan.
	await histogram(project, "node-a", [0, 10, 20], [0, 1, 1, 0], 2n);
	await histogram(project, "node-b", [0, 5, 10, 20], [0, 40, 58, 0, 0]);
	const measure = {
		name: "cpu",
		metric: "recount.node.process.cpu.utilization.distribution",
		calculation: "p50" as const,
		combine: "sum" as const,
	};
	// The collector's idle count, which a heatmap of this distribution also reads.
	await fixture.client.command({
		query: insertPoints({
			metric_name: "'recount.collection.process.coverage'",
			unit: "'{process}'",
			point_attributes: `[${stringNode("/coverage", "'cpu_idle'")}]`,
		}),
		query_params: {
			project,
			source: "node-a",
			host: "node-a",
			time: ms.toString(),
			integer: "7",
			sample: randomUUID(),
			stream: "node-a/coverage",
			epoch: "epoch",
		},
	});
	const pooled = await run(project, {
		shape: "timeseries",
		heatmap: true,
		range,
		interval: "1m",
		measures: [measure],
	});
	// Node B's 5 bound is not shared, so its counts merge into the 0–10 bucket.
	expect(pooled.series[0].bounds).toEqual([0, 10, 20]);
	expect(
		pooled.omissions?.find((series) => series.measure === "cpu")?.points[0]
			.value,
	).toBe(7);
	expect(pooled.series[0].points[0].counts).toEqual([0, 99, 1, 0]);
	expect(pooled.series[0].points[0].value).toBeCloseTo(500 / 99);
	const counted = await run(project, {
		shape: "table",
		range,
		measures: [{ ...measure, calculation: "count" }],
	});
	expect(counted.series[0].points[0].value).toBe(100);
	// A week per day starts days before the points and still finds them.
	const week = await run(project, {
		shape: "timeseries",
		heatmap: true,
		range: {
			from: new Date(from.getTime() - 6 * 86_400_000).toISOString(),
			to: range.to,
		},
		interval: "1d",
		measures: [measure],
	});
	expect(week.series[0].points.map((point) => point.counts)).toEqual([
		[0, 99, 1, 0],
	]);
	const grouped = await run(project, {
		shape: "table",
		range,
		measures: [{ ...measure, calculation: "p99" }],
		groupBy: ["node"],
		limit: 1,
		other: true,
	});
	const [top, other] = grouped.series;
	expect([top.group, other.other]).toEqual([["node-a"], true]);
	expect(top.points[0].value).toBeCloseTo(19.8);
	expect(other.points[0].value).toBeCloseTo(9.9);
});

test("discovered histogram groups filter independently and pool on shared scans", async () => {
	const project = randomUUID();
	const bounds = [0, 10, 20];
	const metric = "recount.node.process.cpu.utilization.distribution";
	await histogram(project, "node", bounds, [0, 2, 0, 0], 0n, {
		uid: 10,
		job: 5,
	});
	await histogram(project, "node", bounds, [0, 2, 0, 0], 2n, {
		uid: 10,
		job: 5,
	});
	await histogram(project, "node", bounds, [0, 0, 4, 0], 2n, {
		uid: 20,
		job: 6,
	});
	for (const [at, uid, job, idle] of [
		[0n, 10, 5, 1],
		[2n, 10, 5, 1],
		[2n, 20, 6, 4],
	] as const) {
		await fixture.client.command({
			query: insertPoints({
				metric_name: "'recount.collection.process.coverage'",
				unit: "'{process}'",
				point_attributes: `[${stringNode("/coverage", "'cpu_idle'")},${nodeInt("process.real_user.id", uid)},${nodeInt("recount.slurm.job.id", job)}]`,
			}),
			query_params: {
				project,
				source: "node",
				host: "node",
				time: (ms + at * SECOND).toString(),
				integer: String(idle),
				sample: randomUUID(),
				stream: `coverage/${uid}/${job}`,
				epoch: "epoch",
			},
		});
	}
	const definition = (await listMetrics(fixture.reader, project)).find(
		(item) => item.name === metric,
	);
	const attributes = await listAttributes(fixture.reader, project, metric);
	expect(capabilities(definition, attributes).attributes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				key: "process.real_user.id",
				kind: 3,
				scope: "point",
			}),
			expect.objectContaining({
				key: "recount.slurm.job.id",
				kind: 3,
				scope: "point",
			}),
		]),
	);
	const query = {
		shape: "timeseries",
		heatmap: true,
		range,
		interval: "1m",
		groupBy: ["node"],
		measures: [{ name: "cpu", metric, calculation: "count", combine: "sum" }],
	} satisfies AnalyticsQuery;
	const counts = (result: Awaited<ReturnType<typeof run>>) =>
		result.series[0]?.points[0]?.counts;
	const omission = (result: Awaited<ReturnType<typeof run>>) =>
		result.omissions?.[0]?.points[0]?.value;
	const pooled = await run(project, query);
	expect(counts(pooled)).toEqual([0, 2, 2, 0]);
	expect(omission(pooled)).toBe(3);
	const byUser = await run(project, {
		...query,
		groupBy: ['attributes["process.real_user.id"]'],
	});
	expect(
		byUser.series.map(({ group, points }) => [group[0], points[0].value]),
	).toEqual([
		["20", 4],
		["10", 2],
	]);
	for (const [field, value, expected, idle] of [
		['attributes["process.real_user.id"]', "10", [0, 2, 0, 0], 1],
		['attributes["recount.slurm.job.id"]', "6", [0, 0, 4, 0], 4],
	] as const) {
		const filtered = await run(project, {
			...query,
			measures: [
				{
					...query.measures[0],
					filters: [{ field, op: "eq", values: [value] }],
				},
			],
		});
		expect(counts(filtered)).toEqual([...expected]);
		expect(omission(filtered)).toBe(idle);
	}
});

test("a spread bounds each value by the sources it combines", async () => {
	const project = randomUUID();
	for (const [node, value] of [
		["node-a", 10],
		["node-b", 20],
		["node-c", 30],
		["node-d", 100],
	] as const)
		await gauge(project, node, 0n, value);
	const band = async (spread: "range" | "middle") =>
		(
			await run(project, {
				shape: "table",
				range,
				measures: [
					{
						name: "memory",
						metric: "recount.node.memory.total",
						calculation: "avg",
						combine: "avg",
					},
				],
				spread,
			})
		).series[0].points[0];
	expect(await band("range")).toMatchObject({ value: 40, low: 10, high: 100 });
	// The middle half uses exact percentiles of the sources, like the combines do.
	expect(await band("middle")).toMatchObject({ low: 20, high: 100 });
	// A sum is larger than each source, so no band is drawn around it.
	const summed = await run(project, {
		shape: "table",
		range,
		measures: [
			{
				name: "memory",
				metric: "recount.node.memory.total",
				calculation: "avg",
				combine: "sum",
			},
		],
		spread: "range",
	});
	expect(summed.series[0].points[0]).toMatchObject({ low: null, high: null });
});

test("a breakdown collapses into one line after formulas run", async () => {
	const project = randomUUID();
	for (const [node, value] of [
		["node-a", 10],
		["node-b", 20],
		["node-c", 30],
		["node-d", 100],
	] as const)
		await gauge(project, node, 0n, value);
	const result = await run(project, {
		shape: "table",
		range,
		measures: [
			{
				name: "A",
				metric: "recount.node.memory.total",
				calculation: "avg",
				combine: "sum",
			},
		],
		formulas: [{ name: "F1", expression: "A * 2" }],
		groupBy: ["node"],
		aggregate: "p50",
	});
	expect(result.aggregate).toBe("p50");
	// The formula runs per node (20, 40, 60, 200), then the median is taken across nodes.
	// It also reports that the median was taken over the four nodes.
	expect(result.series.find((series) => series.measure === "F1")).toEqual({
		measure: "F1",
		group: [],
		percentile: { level: 0.5, values: 4 },
		points: [{ bucketMs: null, value: 60 }],
	});
	// A range then spans the nodes' formula values, even though A adds its sources up.
	const banded = await run(project, {
		shape: "table",
		range,
		measures: [
			{
				name: "A",
				metric: "recount.node.memory.total",
				calculation: "avg",
				combine: "sum",
			},
		],
		formulas: [{ name: "F1", expression: "A * 2" }],
		groupBy: ["node"],
		aggregate: "avg",
		spread: "range",
	});
	expect(
		banded.series.find((series) => series.measure === "F1")?.points,
	).toEqual([{ bucketMs: null, value: 80, low: 20, high: 200 }]);
});

test("counters use positive differences within continuity segments", async () => {
	const project = randomUUID();
	await counter(project, "node-a", 0n, 10);
	await counter(project, "node-a", 30n, 40);
	await counter(project, "node-a", 60n, 100);
	// A restart starts a new continuity segment at a lower value; it is not a drop.
	await counter(project, "node-a", 90n, 5, { stream: "restart" });
	await counter(project, "node-a", 100n, 15, { stream: "restart" });
	await counter(project, "node-a", 30n, 999, { mode: "system" });
	await counter(project, "node-a", 40n, 1009, { mode: "system" });
	const measure = {
		name: "cpu",
		metric: "recount.node.cpu.time",
		calculation: "increase" as const,
		combine: "sum" as const,
		filters: [
			{ field: 'attributes["cpu.mode"]', op: "in" as const, values: ["user"] },
		],
	};
	const increase = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [measure],
	});
	expect(increase.series[0].points).toEqual([
		{ bucketMs: from.getTime(), value: 30 },
		{ bucketMs: from.getTime() + 60_000, value: 70 },
	]);
	const rate = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [{ ...measure, calculation: "rate" }],
	});
	expect(rate.series[0].points[0].value).toBeCloseTo(0.5);
	// A range ending 20 s into a bucket divides that bucket's increase by 20 s, not 60 s.
	const partial = await run(project, {
		shape: "timeseries",
		range: {
			from: range.from,
			to: new Date(from.getTime() + 80_000).toISOString(),
		},
		interval: "1m",
		measures: [{ ...measure, calculation: "rate" }],
	});
	expect(partial.series[0].points[1].value).toBeCloseTo(60 / 20);
	const byMode = await run(project, {
		shape: "table",
		range,
		measures: [{ ...measure, filters: [] }],
		groupBy: ['attributes["cpu.mode"]'],
	});
	expect(
		Object.fromEntries(
			byMode.series.map((series) => [series.group[0], series.points[0].value]),
		),
	).toEqual({ user: 100, system: 10 });
});

test("marker filters use stream evidence and fail when it is missing", async () => {
	const project = randomUUID();
	await counter(project, "node-a", 0n, 10);
	await counter(project, "node-a", 30n, 40);
	const measure = {
		name: "cpu",
		metric: "recount.node.cpu.time",
		calculation: "increase" as const,
		combine: "sum" as const,
	};
	const input = {
		shape: "timeseries" as const,
		range,
		interval: "1m" as const,
		measures: [measure],
	};
	const markers = {
		...input,
		filters: [
			{
				field: 'resource.attributes["recount.host.boot_id"]',
				op: "in" as const,
				values: ["epoch"],
			},
		],
	};
	expect((await run(project, markers)).series[0].points[0].value).toBe(30);
	await fixture.client.command({
		query:
			"ALTER TABLE metric_streams DELETE WHERE project_id = {project:String} SETTINGS mutations_sync = 2",
		query_params: { project },
	});
	await expect(run(project, markers)).rejects.toMatchObject({
		code: "UNAVAILABLE",
	});
	expect((await run(project, input)).series[0].points[0].value).toBe(30);
});

test("calculations must suit the metric kind, and projects stay isolated", async () => {
	const project = randomUUID(),
		other = randomUUID();
	await counter(project, "node-a", 0n, 1);
	await gauge(other, "node-x", 0n, 7);
	expect(
		await rejection(
			run(project, {
				shape: "table",
				range,
				measures: [
					{
						name: "cpu",
						metric: "recount.node.cpu.time",
						calculation: "avg",
						combine: "sum",
					},
				],
			}),
		),
	).toBe("INVALID_CALCULATION");
	// Another project's metric is unknown here, not merely empty.
	expect(
		await rejection(
			run(project, {
				shape: "table",
				range,
				measures: [
					{
						name: "memory",
						metric: "recount.node.memory.total",
						calculation: "last",
						combine: "sum",
					},
				],
			}),
		),
	).toBe("INVALID_QUERY");
});

test("discovery catalogs metrics and attributes as points arrive", async () => {
	const project = randomUUID();
	await counter(project, "node-a", 0n, 1);
	await gauge(project, "node-a", 0n, 7);
	const metrics = await listMetrics(fixture.reader, project);
	expect(
		metrics.map((metric) => [metric.name, metric.behavior, metric.unit]),
	).toEqual([
		["recount.node.cpu.time", "counter", "s"],
		["recount.node.memory.total", "gauge", "By"],
	]);
	const attributes = await listAttributes(
		fixture.reader,
		project,
		"recount.node.cpu.time",
	);
	const keys = attributes.map(
		(attribute) => `${attribute.scope}:${attribute.key}`,
	);
	expect(keys).toContain("point:cpu.mode");
	expect(keys).toContain("resource:host.id");
	// Continuity markers distinguish segments internally and are never offered.
	expect(keys).not.toContain("resource:recount.host.boot_id");
	expect(keys).not.toContain("resource:recount.collection.epoch_id");
	expect(await listMetrics(fixture.reader, randomUUID())).toEqual([]);
});

test("attribute value suggestions list a project's recent values, most frequent first", async () => {
	const project = randomUUID();
	for (const [at, mode] of [
		[0n, "user"],
		[10n, "user"],
		[20n, "system"],
	] as const)
		await counter(project, "node-a", at, 1, { mode });
	await counter(randomUUID(), "node-b", 0n, 1, { mode: "steal" });
	const field = 'attributes["cpu.mode"]';
	const now = from.getTime() + 300_000;
	expect(
		await listAttributeValues(
			fixture.reader,
			project,
			field,
			"recount.node.cpu.time",
			undefined,
			now,
		),
	).toEqual(["user", "system"]);
	// Values from more than a day before are not suggested.
	expect(
		await listAttributeValues(
			fixture.reader,
			project,
			field,
			undefined,
			undefined,
			now + 2 * 86_400_000,
		),
	).toEqual([]);
});

test("formulas combine measures per group, extra groups fold into Other, and comparisons line up", async () => {
	const project = randomUUID();
	await gauge(project, "node-a", 0n, 300);
	await gauge(project, "node-b", 0n, 200);
	await gauge(project, "node-c", 0n, 100);
	// The previous five minutes: one earlier reading for node-a.
	await gauge(project, "node-a", -240n, 150);
	const memory = (name: string) => ({
		name,
		metric: "recount.node.memory.total",
		calculation: "avg" as const,
		combine: "sum" as const,
	});
	const result = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [memory("total"), memory("other")],
		formulas: [{ name: "share", expression: "(total - other / 2) / 100" }],
		groupBy: ["node"],
		limit: 2,
		other: true,
		compare: { previous: true },
	});
	const current = (measure: string) =>
		Object.fromEntries(
			result.series
				.filter((series) => series.measure === measure && !series.comparison)
				.map((series) => [
					series.other ? "Other" : series.group[0],
					series.points[0]?.value,
				]),
		);
	expect(current("total")).toEqual({
		"node-a": 300,
		"node-b": 200,
		Other: 100,
	});
	expect(current("share")).toEqual({ "node-a": 1.5, "node-b": 1, Other: 0.5 });
	expect(result.limited).toBe(true);
	const earlier = result.series.find(
		(series) => series.measure === "total" && series.comparison,
	);
	// Shifted forward by the window length, so it lines up with the current buckets.
	expect(earlier?.group).toEqual(["node-a"]);
	expect(earlier?.points).toEqual([
		{ bucketMs: from.getTime() + 60_000, value: 150 },
	]);
	expect(result.compared?.to).toEqual(from);
	// Without collector heartbeats, whether a node was online is unknown rather than false.
	expect(result.coverage).toBeNull();
	// Formulas may only name the query's own measures.
	expect(() =>
		parseQuery({
			shape: "table",
			range,
			measures: [memory("total")],
			formulas: [{ name: "bad", expression: "total + missing" }],
		}),
	).toThrow(InputError);
});

test("timeseries report which buckets each node's collector was online in", async () => {
	const project = randomUUID();
	const heartbeat = async (node: string, at: bigint) =>
		fixture.client.command({
			query: insertPoints({
				metric_name: "'recount.collection.discovered.processes'",
				metric_metadata: `[${stringNode("/recount.analytics.heartbeat", "'true'")}]`,
			}),
			query_params: {
				project,
				source: node,
				host: node,
				time: (ms + at * SECOND).toString(),
				integer: "10",
				sample: randomUUID(),
				stream: `${node}/heartbeat`,
				epoch: "epoch",
			},
		});
	await gauge(project, "node-a", 0n, 100);
	await heartbeat("node-a", 0n);
	await heartbeat("node-a", 70n);
	await heartbeat("node-b", 130n);
	const result = await run(project, {
		shape: "timeseries",
		range,
		interval: "1m",
		measures: [
			{
				name: "memory",
				metric: "recount.node.memory.total",
				calculation: "avg",
				combine: "sum",
			},
		],
	});
	const minute = (n: number) => from.getTime() + n * 60_000;
	expect(result.coverage).toEqual({
		"node-a": [minute(0), minute(1)],
		"node-b": [minute(2)],
	});
});
