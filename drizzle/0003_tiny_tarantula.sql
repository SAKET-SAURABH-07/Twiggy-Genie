CREATE TABLE "order_confirmation_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"snapshot_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_confirmation_approvals_kind_check" CHECK ("order_confirmation_approvals"."kind" IN ('NORMAL', 'HIGH_VALUE')),
	CONSTRAINT "order_confirmation_approvals_snapshot_hash_check" CHECK ("order_confirmation_approvals"."snapshot_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "order_confirmations" ADD COLUMN "snapshot_hash" varchar(64) NOT NULL;--> statement-breakpoint
ALTER TABLE "order_confirmation_approvals" ADD CONSTRAINT "order_confirmation_approvals_confirmation_id_order_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."order_confirmations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_confirmation_approvals" ADD CONSTRAINT "order_confirmation_approvals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "order_confirmation_approvals_confirmation_kind_unique" ON "order_confirmation_approvals" USING btree ("confirmation_id","kind");--> statement-breakpoint
CREATE INDEX "order_confirmation_approvals_confirmation_id_idx" ON "order_confirmation_approvals" USING btree ("confirmation_id");--> statement-breakpoint
CREATE INDEX "order_confirmation_approvals_user_id_idx" ON "order_confirmation_approvals" USING btree ("user_id");