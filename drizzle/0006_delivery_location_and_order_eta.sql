ALTER TABLE "user_profiles" ADD COLUMN "delivery_lat" double precision;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD COLUMN "delivery_lng" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "eta_minutes" integer;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_delivery_location_check" CHECK (("user_profiles"."delivery_lat" IS NULL AND "user_profiles"."delivery_lng" IS NULL) OR ("user_profiles"."delivery_lat" IS NOT NULL AND "user_profiles"."delivery_lng" IS NOT NULL AND "user_profiles"."delivery_lat" BETWEEN -90 AND 90 AND "user_profiles"."delivery_lng" BETWEEN -180 AND 180));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_eta_minutes_check" CHECK ("orders"."eta_minutes" IS NULL OR "orders"."eta_minutes" >= 0);--> statement-breakpoint
-- Moving the delivery location changes the ETA a customer approved, so it must invalidate
-- unconsumed confirmations exactly like an address or city change (see migration 0005).
CREATE OR REPLACE FUNCTION "public"."twiggy_invalidate_confirmations_on_profile_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dietary_preference" IS DISTINCT FROM OLD."dietary_preference"
     OR NEW."allergens" IS DISTINCT FROM OLD."allergens"
     OR NEW."delivery_address" IS DISTINCT FROM OLD."delivery_address"
     OR NEW."city" IS DISTINCT FROM OLD."city"
     OR NEW."delivery_lat" IS DISTINCT FROM OLD."delivery_lat"
     OR NEW."delivery_lng" IS DISTINCT FROM OLD."delivery_lng" THEN
    DELETE FROM "public"."order_confirmations"
     WHERE "user_id" = NEW."user_id"
       AND "consumed_at" IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "user_profiles_invalidate_confirmations" ON "public"."user_profiles";
--> statement-breakpoint
CREATE TRIGGER "user_profiles_invalidate_confirmations"
AFTER UPDATE OF "dietary_preference", "allergens", "delivery_address", "city", "delivery_lat", "delivery_lng" ON "public"."user_profiles"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_invalidate_confirmations_on_profile_change"();
