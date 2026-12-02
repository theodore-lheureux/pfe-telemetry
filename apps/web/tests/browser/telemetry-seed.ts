import type { ClickHouseClient } from "@clickhouse/client";

const NODES = 3;
const HOURS = 2;
const STEP_MS = 10_000;
const CPU_RATES: Record<string, number> = { user: 0.6, system: 0.2, idle: 3.2 };
const MEMORY_TOTAL = 8 * 1024 ** 3;

const stringAttribute = (key: string, value: string) => [
	`/${key}`,
	2,
	value,
	null,
	null,
	null,
	null,
];

interface SeedSeries {
	metric: string;
	kind: number;
	unit: string;
	counter?: boolean;
	mode?: string;
	value: (node: number, step: number) => number;
}

const SERIES: SeedSeries[] = [
	...Object.entries(CPU_RATES).map(([mode, rate]) => ({
		metric: "recount.node.cpu.time",
		kind: 2,
		unit: "s",
		counter: true,
		mode,
		value: (node: number, step: number) =>
			(rate * (1 + node / 4) * step * STEP_MS) / 1000,
	})),
	{
		metric: "recount.node.memory.total",
		kind: 1,
		unit: "By",
		value: () => MEMORY_TOTAL,
	},
	{
		metric: "recount.node.memory.available",
		kind: 1,
		unit: "By",
		value: (node, step) => MEMORY_TOTAL * (0.6 - node / 10 + (step % 30) / 300),
	},
	{
		metric: "recount.collection.discovered.processes",
		kind: 1,
		unit: "{process}",
		value: (node, step) => 180 + node * 20 + (step % 7),
	},
];

/**
 * Writes fixed node telemetry for the last two hours into an owned browser-test project:
 * CPU time per mode, memory and process counts for three nodes.
 */
export async function seedNodeTelemetry(
	client: ClickHouseClient,
	project: string,
) {
	const end = Math.floor(Date.now() / STEP_MS) * STEP_MS;
	const start = end - HOURS * 3_600_000;
	const steps = (end - start) / STEP_MS;
	const series = [];
	const streams = [];
	const points = [];
	for (let node = 0; node < NODES; node++) {
		const host = `seed-node-${node + 1}`;
		for (const [index, definition] of SERIES.entries()) {
			const id = String(1_000 + node * 100 + index);
			const stream = `seed${id.padStart(12, "0")}`;
			series.push({
				project_id: project,
				source_id: project,
				resource_id: host,
				host_id: host,
				resource_kind: 1,
				resource_attributes: [stringAttribute("host.name", host)],
				point_attributes: definition.mode
					? [stringAttribute("cpu.mode", definition.mode)]
					: [],
				metric_name: definition.metric,
				metric_kind: definition.kind,
				temporality: definition.counter ? 2 : 0,
				monotonic: definition.counter ? 1 : 2,
				unit: definition.unit,
				series_id: id,
				logical_series_id: id,
				first_seen_unix_milli: String(start),
				last_seen_unix_milli: String(end),
			});
			streams.push({ project_id: project, stream_id: stream });
			for (let step = 0; step <= steps; step++) {
				const time = start + step * STEP_MS;
				const value = definition.value(node, step);
				points.push({
					project_id: project,
					metric_name: definition.metric,
					series_id: id,
					stream_id: stream,
					time_unix_milli: String(time),
					event_day: Math.floor(time / 86_400_000),
					raw_offset: step + 1,
					...(definition.unit === "s"
						? { value_kind: 2, double_value: value }
						: { value_kind: 1, int_value: String(Math.round(value)) }),
				});
			}
		}
	}
	const insert = (table: string, values: Record<string, unknown>[]) =>
		client.insert({
			table: `telemetry.${table}`,
			values,
			format: "JSONEachRow",
			clickhouse_settings: { input_format_json_named_tuples_as_objects: 0 },
		});
	await insert("metric_series", series);
	await insert("metric_streams", streams);
	await insert("metric_points", points);
	await insert("deliveries", [
		{
			project_id: project,
			source_id: project,
			raw_offset: steps + 1,
			received_unix_nano: String(BigInt(end + 1) * 1_000_000n),
			min_event_unix_milli: String(start),
			max_event_unix_milli: String(end),
		},
	]);
}

export async function clearTelemetry(
	client: ClickHouseClient,
	project: string,
) {
	for (const table of [
		"metric_points",
		"metric_series",
		"activity_series",
		"deliveries",
		"activity_receipts",
	])
		await client.command({
			query: `ALTER TABLE telemetry.${table} DELETE WHERE project_id = {project:String} SETTINGS mutations_sync = 1`,
			query_params: { project },
		});
}
