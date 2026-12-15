import { OperationError } from "../lib/operation-error";
import { type Actor, requireProject } from "../organizations/access.server";
import type { ProjectReference } from "../organizations/contracts";
import { isDeveloper, semaphoreConfiguration } from "./config.server";
import { type WorkflowInput, workflowFleet } from "./contracts";
import {
	claimLab,
	type Database,
	type Fleet,
	generatedLab,
	labOwner,
	transferLab,
	workflowEnrollmentKey,
} from "./labs.server";
import { Semaphore } from "./semaphore.server";
import { enrollsCollectors } from "./template-metadata.server";

export type DeveloperDependencies = {
	allowed: (id: string) => boolean;
	authorize: (
		database: Database,
		actor: Actor,
		reference: ProjectReference,
		action: "read" | "admin",
	) => Promise<unknown>;
	connector: () => Semaphore | null;
	labs: {
		generate: typeof generatedLab;
		owner: typeof labOwner;
		claim: typeof claimLab;
		transfer: typeof transferLab;
		key: typeof workflowEnrollmentKey;
	};
};
const defaults: DeveloperDependencies = {
	allowed: isDeveloper,
	authorize: requireProject,
	connector: () => {
		const config = semaphoreConfiguration();
		return config ? new Semaphore(config) : null;
	},
	labs: {
		generate: generatedLab,
		owner: labOwner,
		claim: claimLab,
		transfer: transferLab,
		key: workflowEnrollmentKey,
	},
};

const createFleets: Partial<Record<WorkflowInput["action"], Fleet>> = {
	"create-cpu": "aws-cpu",
	"create-gpu": "gcp-gpu",
};
function labFleet(input: WorkflowInput): Fleet {
	return createFleets[input.action] ?? workflowFleet(input.action, input.fleet);
}
function sameProject(a: ProjectReference, b: ProjectReference) {
	return a.projectId === b.projectId && a.organizationId === b.organizationId;
}

export function developerOperations(deps: DeveloperDependencies = defaults) {
	async function authorizeLab(
		database: Database,
		actor: Actor,
		reference: ProjectReference,
		lab: string,
		fleet: Fleet,
		permission: "read" | "admin",
	) {
		const owner = await deps.labs.owner(database, lab, fleet);
		if (!owner || !sameProject(owner, reference))
			throw new OperationError("NOT_FOUND", "Lab not found");
		await deps.authorize(database, actor, owner, permission);
	}
	async function authorize(
		database: Database,
		actor: Actor,
		reference: ProjectReference,
		action: "read" | "admin",
	) {
		if (!deps.allowed(actor.id))
			throw new OperationError("FORBIDDEN", "Developer access required");
		await deps.authorize(database, actor, reference, action);
		const connector = deps.connector();
		if (!connector)
			throw new OperationError(
				"UNAVAILABLE",
				"Developer workflows are disabled",
			);
		return connector;
	}
	return {
		async capability(
			database: Database,
			actor: Actor,
			reference: ProjectReference,
		) {
			if (!deps.allowed(actor.id)) return null;
			try {
				await deps.authorize(database, actor, reference, "admin");
			} catch (error) {
				if (
					error instanceof OperationError &&
					["FORBIDDEN", "NOT_FOUND"].includes(error.code)
				)
					return null;
				throw error;
			}
			if (!deps.connector()) return null;
			return {
				enabled: true as const,
				gpuEnabled: semaphoreConfiguration()?.gpuEnabled ?? false,
			};
		},
		async recent(
			database: Database,
			actor: Actor,
			reference: ProjectReference,
		) {
			return (await authorize(database, actor, reference, "read")).recent(
				reference.projectId,
				(lab, fleet) =>
					authorizeLab(database, actor, reference, lab, fleet, "read"),
			);
		},
		async run(database: Database, actor: Actor, value: WorkflowInput) {
			const connector = await authorize(database, actor, value, "admin");
			if (value.action === "list") return connector.run(value, {});
			const input = { ...value, lab: value.lab || deps.labs.generate() };
			const fleet = labFleet(input);
			const project = {
				organizationId: input.organizationId,
				projectId: input.projectId,
			};
			if (input.action.startsWith("create"))
				await deps.labs.claim(database, project, input.lab, fleet);
			else if (input.action === "move") {
				// Moving needs admin on both the lab's project and the destination.
				const owner = await deps.labs.owner(database, input.lab, fleet);
				if (!owner) throw new OperationError("NOT_FOUND", "Lab not found");
				await deps.authorize(database, actor, owner, "admin");
			} else
				await authorizeLab(database, actor, input, input.lab, fleet, "admin");
			const scope: Record<string, string> = {
				DEMO_PROJECT_ID: input.projectId,
			};
			if (enrollsCollectors(input.action))
				scope.DEMO_ENROLLMENT_KEY = await deps.labs.key(database, actor, input);
			const task = await connector.run(input, scope);
			if (input.action === "move")
				await deps.labs.transfer(database, input.lab, fleet, project);
			return task;
		},
		async output(
			database: Database,
			actor: Actor,
			input: ProjectReference & { taskId: number },
		) {
			return (await authorize(database, actor, input, "read")).output(
				input.projectId,
				input.taskId,
				(lab, fleet) =>
					authorizeLab(database, actor, input, lab, fleet, "read"),
			);
		},
	};
}
