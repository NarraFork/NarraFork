CREATE TABLE "project_knowledge_files" (
	"project_id" text NOT NULL,
	"path" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"body" text NOT NULL,
	"stamp" text NOT NULL,
	CONSTRAINT "project_knowledge_files_project_id_path_pk" PRIMARY KEY("project_id","path")
);
--> statement-breakpoint
CREATE TABLE "project_knowledge_links" (
	"project_id" text NOT NULL,
	"from_path" text NOT NULL,
	"kind" text NOT NULL,
	"to_path" text NOT NULL,
	CONSTRAINT "project_knowledge_links_project_id_from_path_kind_to_path_pk" PRIMARY KEY("project_id","from_path","kind","to_path")
);
--> statement-breakpoint
ALTER TABLE "project_knowledge_files" ADD CONSTRAINT "project_knowledge_files_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_knowledge_links" ADD CONSTRAINT "project_knowledge_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_project_knowledge_links_to" ON "project_knowledge_links" USING btree ("project_id","to_path");