import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	primaryKey,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { appSchema } from "./auth-schema";
import { project } from "./projects-schema";

// The project that owns a developer-workflow lab. Existing-lab workflows are authorized
// against this project; moving a lab transfers it.
export const developerLab = appSchema.table(
	"developer_lab",
	{
		fleet: text("fleet").notNull(),
		lab: text("lab").notNull(),
		organizationId: text("organization_id").notNull(),
		projectId: uuid("project_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.fleet, table.lab] }),
		foreignKey({
			name: "developer_lab_project_organization_fk",
			columns: [table.projectId, table.organizationId],
			foreignColumns: [project.id, project.organizationId],
		}).onDelete("cascade"),
		check("developer_lab_fleet", sql`${table.fleet} IN ('aws-cpu', 'gcp-gpu')`),
		check("developer_lab_name", sql`${table.lab} ~ '^[a-z][a-z0-9-]{0,23}$'`),
	],
);
