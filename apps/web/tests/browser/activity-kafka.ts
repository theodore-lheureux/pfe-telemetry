import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import kafkajs, { type Admin, Kafka, logLevel } from "kafkajs";

// The ACL enums are not named ES module exports of this CommonJS package.
const {
	AclOperationTypes,
	AclPermissionTypes,
	AclResourceTypes,
	ResourcePatternTypes,
} = kafkajs;

const passwordFile = () =>
	process.env.RECOUNT_ACTIVITY_KAFKA_ADMIN_PASSWORD_FILE;

/** The Activity test's Kafka client: the administrator on an authenticated broker. */
export function activityKafka() {
	const file = passwordFile();
	return new Kafka({
		clientId: "recount-activity-browser-test",
		brokers: (process.env.RECOUNT_ACTIVITY_KAFKA_BROKERS ?? "").split(","),
		sasl: file
			? {
					mechanism: "scram-sha-512",
					username: "admin",
					password: readFileSync(file, "utf8").trimEnd(),
				}
			: undefined,
		logLevel: logLevel.NOTHING,
	});
}

function topics() {
	return [process.env.RECOUNT_RAW_TOPIC, process.env.RECOUNT_LIVE_TOPIC].filter(
		(topic): topic is string => !!topic?.startsWith("recount.test.activity."),
	);
}

// The grants init-acls.sh gives the Live gateway on the shared topics, for the test's own.
function liveAcls() {
	const allow = {
		principal: "User:live",
		host: "*",
		operation: AclOperationTypes.READ,
		permissionType: AclPermissionTypes.ALLOW,
	};
	return topics().flatMap((topic) => [
		{
			...allow,
			resourceType: AclResourceTypes.TOPIC,
			resourceName: topic,
			resourcePatternType: ResourcePatternTypes.LITERAL,
		},
		{
			...allow,
			resourceType: AclResourceTypes.GROUP,
			resourceName: `recount-reader-${createHash("sha256").update(topic).digest("hex").slice(0, 12)}-`,
			resourcePatternType: ResourcePatternTypes.PREFIXED,
		},
	]);
}

export async function grantActivityTopics(admin: Admin) {
	if (passwordFile()) await admin.createAcls({ acl: liveAcls() });
}

/** Removes the run's topics and grants; safe to repeat after the spec cleaned up. */
export async function revokeActivityTopics(admin: Admin) {
	if (passwordFile()) await admin.deleteAcls({ filters: liveAcls() });
	const existing = new Set(await admin.listTopics());
	const owned = topics().filter((topic) => existing.has(topic));
	if (owned.length) await admin.deleteTopics({ topics: owned });
}
