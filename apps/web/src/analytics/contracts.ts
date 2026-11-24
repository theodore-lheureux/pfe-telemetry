import type { ProjectReference } from "../organizations/contracts";
import type { CalculatedMetric } from "./calculated-metrics";

// The typed analytical query contract from docs/telemetry-semantic-model.md. Builders,
// saved analyses and execution pages produce it; only the server compiles it to SQL.

export const INTERVALS = {
	"2s": 2,
	"10s": 10,
	"1m": 60,
	"5m": 300,
	"15m": 900,
	"1h": 3600,
	"1d": 86400,
} as const;
export type Interval = keyof typeof INTERVALS;

export const RELATIVE_RANGES = {
	"15m": 900,
	"1h": 3600,
	"6h": 21600,
	"24h": 86400,
	"7d": 604800,
	"30d": 2592000,
} as const;
export type RelativeRange = keyof typeof RELATIVE_RANGES;

export const MAX_RANGE_SECONDS = 2592000;
export const MAX_BUCKETS = 600;
/** Series letters A–Z. */
export const MAX_MEASURES = 26;
export const MAX_FILTERS = 8;
export const MAX_GROUP_BY = 2;
export const MAX_SERIES = 50;
/** The most groups a query may keep, such as one row per node of a cluster. */
export const MAX_SERIES_LIMIT = 1000;
export const DEFAULT_SERIES_LIMIT = 25;
export const MAX_FORMULAS = 26;
/** Rows one query may return: measures × groups × buckets, per window. */
export const MAX_RESULT_POINTS = 200_000;
/**
 * A band around each line from the sources it combines: their full range, or the
 * middle half (25th to 75th percentile), which ignores single outliers.
 */
export const SPREADS = ["range", "middle"] as const;
export type Spread = (typeof SPREADS)[number];
export const COMPARE_UNITS = ["hours", "days", "weeks", "months"] as const;
export type CompareUnit = (typeof COMPARE_UNITS)[number];

/** Core fields, or attribute lookups such as `attributes["cpu.mode"]`. */
export type FieldName = string;
export type CoreField =
	| "execution"
	| "node"
	| "host"
	| "resource.id"
	| "resource.kind"
	| "scope.name";

export const HISTOGRAM_PERCENTILES = [
	"p50",
	"p75",
	"p90",
	"p95",
	"p99",
] as const;
export type HistogramPercentile = (typeof HISTOGRAM_PERCENTILES)[number];
export type Calculation =
	| "last"
	| "avg"
	| "min"
	| "max"
	| "sum"
	| "rate"
	| "increase"
	/** Observations a histogram counted. */
	| "count"
	| HistogramPercentile;
/** How the values of a measure's sources combine per bucket (and per group). */
export const COMBINES = [
	"sum",
	"avg",
	"count",
	"min",
	"max",
	"p50",
	"p90",
	"p95",
	"p99",
] as const;
export type Combine = (typeof COMBINES)[number];
export type FilterOperator =
	| "eq"
	| "neq"
	| "in"
	| "not_in"
	| "exists"
	| "not_exists";

export interface Filter {
	field: FieldName;
	op: FilterOperator;
	values?: string[];
}

export interface Measure {
	name: string;
	metric: string;
	calculation: Calculation;
	combine: Combine;
	filters?: Filter[];
}

export type QueryRange = { last: RelativeRange } | { from: string; to: string };

/** A named arithmetic expression over measure names, evaluated per bucket and group. */
export interface Formula {
	name: string;
	expression: string;
}

/** The earlier window to compare with: the previous period of equal length, or a fixed offset. */
export type Comparison =
	| { previous: true }
	| { amount: number; unit: CompareUnit };

export interface AnalyticsQuery {
	shape: "timeseries" | "table";
	/** Also returns each bucket's histogram counts. */
	heatmap?: true;
	range: QueryRange;
	/** Required for timeseries; ignored for table results. */
	interval?: Interval;
	measures: Measure[];
	/** When present, results show these instead of the measures they read. */
	formulas?: Formula[];
	filters?: Filter[];
	groupBy?: FieldName[];
	/** Groups kept per measure, largest first; defaults to `DEFAULT_SERIES_LIMIT`. */
	limit?: number;
	/** Fold the groups past the limit into one "Other" series. */
	other?: boolean;
	compare?: Comparison;
	/**
	 * Collapses the groups of each measure or formula into one series, after formulas
	 * run, such as the 99th percentile of CPU usage across nodes. Requires `groupBy`.
	 */
	aggregate?: Combine;
	/** Returns each bucket's band across the sources a measure combines. */
	spread?: Spread;
}

export type RunQueryInput = ProjectReference & { query: AnalyticsQuery };
/** Without a metric, lists the attributes seen on any metric in the project. */
export type MetricAttributesInput = ProjectReference & { metric?: string };
/** An attribute field whose recent values are suggested, optionally for one metric. */
export type AttributeValuesInput = MetricAttributesInput & { field: string };

/** How a stored metric behaves, which decides the calculations it allows. */
export type MetricBehavior =
	| "gauge"
	| "counter"
	| "delta"
	| "histogram"
	| "unsupported";

export interface MetricDefinition {
	name: string;
	label?: string;
	calculated?: CalculatedMetric;
	kind: number;
	temporality: number;
	monotonic: boolean | null;
	unit: string;
	description: string;
	behavior: MetricBehavior;
	/** Fields that identify histogram streams sampled together. */
	histogramScanPartition?: string[];
	presentation?: MetricPresentation;
	firstSeen: Date;
	lastSeen: Date;
	/** Members' status; a hidden metric is left out of choices but still queryable. */
	status?: DefinitionStatus;
	/** The members' description, which comes before the instrumentation's. */
	note?: string;
	/** The attribute field members chose to break this metric down by. */
	defaultBreakdown?: string;
}

export interface MetricCoverage {
	metric: string;
	omitted: string;
	mode: "excluded" | "partial";
	reason?: string;
	shown?: string;
	total?: string;
}

export interface MetricPresentation {
	section?: string;
	quantity?: string;
	coverage?: MetricCoverage;
}

/** What members marked a metric or attribute as; unmarked definitions are visible. */
export type DefinitionStatus = "verified" | "hidden";

export interface AttributeDefinition {
	metric: string;
	scope: "resource" | "point";
	key: string;
	kind: number;
	/** Members' status; a hidden attribute is left out of breakdown and filter choices. */
	status?: DefinitionStatus;
	/** The members' description. */
	note?: string;
}

export interface SeriesResult {
	/** A measure or formula name. */
	measure: string;
	/** Group-by values in `groupBy` order; null when a series lacks the field. */
	group: (string | null)[];
	/** The remaining groups past the limit, combined. */
	other?: boolean;
	/** The comparison window, with buckets shifted to line up with the current ones. */
	comparison?: boolean;
	/**
	 * For a percentile across sources or groups: its level, and the most values any
	 * bucket's percentile was taken over, which tells whether it can differ from the max.
	 */
	percentile?: { level: number; values: number };
	/** A heatmap's bucket bounds, shared by every point's `counts`. */
	bounds?: number[];
	/** Bucket start in milliseconds since the epoch, or null for table results. */
	/** `low` and `high` bound the sources' values when the query asks for a spread. */
	points: {
		bucketMs: number | null;
		value: number | null;
		low?: number | null;
		high?: number | null;
		counts?: number[];
	}[];
}

export interface QueryResult {
	shape: AnalyticsQuery["shape"];
	from: Date;
	to: Date;
	bucketSeconds: number | null;
	groupBy: FieldName[];
	measures: {
		name: string;
		metric: string;
		label?: string;
		unit: string;
		presentation?: MetricPresentation;
		calculation: Calculation;
	}[];
	formulas: Formula[];
	series: SeriesResult[];
	/** Counts of subjects intentionally excluded from a distribution, keyed by its series. */
	omissions?: SeriesResult[];
	/** True when more groups matched than the series limit returned. */
	limited: boolean;
	/** The comparison window, when one was requested. */
	compared: { from: Date; to: Date } | null;
	/** Pipeline receive-time watermark, or the latest stored heartbeat bucket when unavailable. */
	ingestedThrough: Date | null;
	/**
	 * Per node, the bucket starts (ms) in which its collector reported at all, which tells
	 * missing heartbeats from missing metric points. Null when coverage is unknown.
	 */
	coverage: Record<string, number[]> | null;
	/** How groups were collapsed, when they were. */
	aggregate?: Combine;
}
