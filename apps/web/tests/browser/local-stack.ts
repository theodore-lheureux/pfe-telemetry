import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { activityKafka, revokeActivityTopics } from "./activity-kafka";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

async function freePort() {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	if (!address || typeof address === "string") throw new Error("No free port");
	return address.port;
}

function contractFixture() {
	const output = execFileSync(
		"cargo",
		[
			"build",
			"--locked",
			"-p",
			"recount-telemetry-validation",
			"--example",
			"contract_fixture",
			"--message-format=json",
		],
		{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
	);
	for (const line of output.split("\n")) {
		if (!line.startsWith("{")) continue;
		const message = JSON.parse(line);
		if (message.target?.name === "contract_fixture" && message.executable)
			return message.executable as string;
	}
	throw new Error("Cargo built no contract_fixture executable");
}

/**
 * Fills unset browser-test settings from the shared local stack's ignored `.env`,
 * including a run-owned Activity topic pair; explicit settings, as in CI, win.
 */
export default async function setupLocalStack() {
	const path = `${root}infra/local/.env`;
	if (!existsSync(path)) return;
	const local = parseEnv(readFileSync(path, "utf8"));
	const fill = (name: string, value: () => string | undefined) => {
		if (process.env[name] !== undefined) return;
		const resolved = value();
		if (resolved) process.env[name] = resolved;
	};
	const clickhouse = `http://127.0.0.1:${local.RECOUNT_CLICKHOUSE_PORT || 18123}`;
	fill(
		"TEST_DATABASE_URL",
		() =>
			local.POSTGRES_PASSWORD &&
			`postgresql://recount:${encodeURIComponent(local.POSTGRES_PASSWORD)}@127.0.0.1:${local.RECOUNT_POSTGRES_PORT || 15432}/recount`,
	);
	fill("RECOUNT_CLICKHOUSE_URL", () => clickhouse);
	fill("RECOUNT_CLICKHOUSE_TEST_URL", () => clickhouse);
	fill("RECOUNT_CLICKHOUSE_TEST_USER", () => "telemetry_admin");
	fill(
		"RECOUNT_CLICKHOUSE_TEST_PASSWORD",
		() => local.CLICKHOUSE_ADMIN_PASSWORD,
	);
	fill(
		"RECOUNT_CLICKHOUSE_READER_PASSWORD",
		() => local.CLICKHOUSE_READER_PASSWORD,
	);
	fill(
		"RECOUNT_CLICKHOUSE_TEST_READER_PASSWORD",
		() => local.CLICKHOUSE_READER_PASSWORD,
	);
	fill("RECOUNT_CONTRACT_FIXTURE", contractFixture);

	const secrets = `${root}infra/local/.state/kafka-secrets`;
	if (
		process.env.RECOUNT_ACTIVITY_TEST_ALLOW_PUBLISH !== undefined ||
		!local.RECOUNT_LIVE_GATEWAY_SECRET ||
		!existsSync(`${secrets}/admin.password`)
	)
		return;
	// Activity publishes only to topics named for this run, never the shared ones.
	const prefix = `recount.test.activity.${randomUUID()}`;
	Object.assign(process.env, {
		RECOUNT_ACTIVITY_TEST_ALLOW_PUBLISH: "1",
		RECOUNT_ACTIVITY_KAFKA_BROKERS: `127.0.0.1:${local.RECOUNT_KAFKA_HOST_PORT || 19092}`,
		RECOUNT_ACTIVITY_KAFKA_ADMIN_PASSWORD_FILE: `${secrets}/admin.password`,
		RECOUNT_KAFKA_PASSWORD_FILE: `${secrets}/live.password`,
		RECOUNT_RAW_TOPIC: `${prefix}.raw`,
		RECOUNT_LIVE_TOPIC: `${prefix}.live`,
		RECOUNT_LIVE_PARTITIONS: "2",
		RECOUNT_LIVE_GATEWAY_SECRET: local.RECOUNT_LIVE_GATEWAY_SECRET,
		RECOUNT_LIVE_GATEWAY_URL: `http://127.0.0.1:${await freePort()}`,
	});
	// The spec removes its topics and grants; this also covers a run that stopped early.
	return async () => {
		const admin = activityKafka().admin();
		await admin.connect();
		try {
			await revokeActivityTopics(admin);
		} finally {
			await admin.disconnect();
		}
	};
}
