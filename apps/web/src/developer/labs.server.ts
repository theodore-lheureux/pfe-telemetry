import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createEnrollmentKey } from "../collectors/collectors.server";
import { developerLab } from "../db/schema";
import { OperationError } from "../lib/operation-error";
import type { Actor } from "../organizations/access.server";
import type { ProjectReference } from "../organizations/contracts";
import type { WorkflowInput } from "./contracts";

export type Database = Parameters<typeof createEnrollmentKey>[0];
export type Fleet = "aws-cpu" | "gcp-gpu";

// Queued tasks run one at a time, so a key must outlive the queue as well as the run.
const KEY_QUEUE_MARGIN_MS = 60 * 60 * 1000;
const TTL_MINUTES = {
	"15m": 15,
	"30m": 30,
	"1h": 60,
	"2h": 120,
	"4h": 240,
} as const;
const MAX_LAB_TTL = "4h";
const MAX_LAB_NODES = 200;

export function generatedLab() {
	return `demo-${randomBytes(8).toString("hex")}`;
}

export async function labOwner(
	database: Database,
	lab: string,
	fleet: Fleet,
): Promise<ProjectReference | null> {
	const [owner] = await database
		.select({
			organizationId: developerLab.organizationId,
			projectId: developerLab.projectId,
		})
		.from(developerLab)
		.where(and(eq(developerLab.fleet, fleet), eq(developerLab.lab, lab)));
	return owner ?? null;
}

/** Records a new lab for the project, or confirms the project already owns it. */
export async function claimLab(
	database: Database,
	reference: ProjectReference,
	lab: string,
	fleet: Fleet,
) {
	await database
		.insert(developerLab)
		.values({ ...reference, lab, fleet })
		.onConflictDoNothing();
	const owner = await labOwner(database, lab, fleet);
	if (
		owner?.projectId !== reference.projectId ||
		owner.organizationId !== reference.organizationId
	)
		throw new OperationError("FORBIDDEN", "Lab belongs to another project");
}

export async function transferLab(
	database: Database,
	lab: string,
	fleet: Fleet,
	reference: ProjectReference,
) {
	await database
		.update(developerLab)
		.set(reference)
		.where(and(eq(developerLab.fleet, fleet), eq(developerLab.lab, lab)));
}

/** A key that lets this workflow's collectors enroll into the current project only. */
export async function workflowEnrollmentKey(
	database: Database,
	actor: Actor,
	input: WorkflowInput & { lab: string },
) {
	const create = input.action.startsWith("create");
	const minutes = TTL_MINUTES[create ? input.ttl : MAX_LAB_TTL];
	const { key } = await createEnrollmentKey(database, actor, {
		organizationId: input.organizationId,
		projectId: input.projectId,
		name: `Developer lab ${input.lab}`,
		maxNodes: create ? Number(input.count) : MAX_LAB_NODES,
		expiresAt: new Date(
			Date.now() + minutes * 60_000 + KEY_QUEUE_MARGIN_MS,
		).toISOString(),
	});
	return key;
}
