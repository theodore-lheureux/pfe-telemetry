CREATE TABLE "app"."developer_lab" (
	"fleet" text NOT NULL,
	"lab" text NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "developer_lab_fleet_lab_pk" PRIMARY KEY("fleet","lab"),
	CONSTRAINT "developer_lab_fleet" CHECK ("app"."developer_lab"."fleet" IN ('aws-cpu', 'gcp-gpu')),
	CONSTRAINT "developer_lab_name" CHECK ("app"."developer_lab"."lab" ~ '^[a-z][a-z0-9-]{0,23}$')
);
--> statement-breakpoint
ALTER TABLE "app"."developer_lab" ADD CONSTRAINT "developer_lab_project_organization_fk" FOREIGN KEY ("project_id","organization_id") REFERENCES "app"."project"("id","organization_id") ON DELETE cascade ON UPDATE no action;