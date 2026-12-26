CREATE TABLE "narrator_block_index_changes" (
	"seq" integer PRIMARY KEY NOT NULL,
	"block_rowid" integer NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL
);
