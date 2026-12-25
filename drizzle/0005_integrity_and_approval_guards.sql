-- Migration 0005: Integrity, profile-invalidation, approval-immutability,
-- cart-item lifecycle and order-item restaurant consistency guards.

-- Constrain saved profile allergens to the 7 supported dataset values.
ALTER TABLE "public"."user_profiles"
  ADD CONSTRAINT "user_profiles_allergens_supported_check"
  CHECK ("allergens" <@ ARRAY['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut']::text[]);
--> statement-breakpoint

-- Whenever present, order_confirmations.snapshot_hash must be lower-case SHA-256 hex.
ALTER TABLE "public"."order_confirmations"
  ADD CONSTRAINT "order_confirmations_snapshot_hash_format_check"
  CHECK ("snapshot_hash" IS NULL OR "snapshot_hash" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint

-- Fast lookup for active unconsumed confirmations (profile invalidation / cleanup).
CREATE INDEX IF NOT EXISTS "order_confirmations_unconsumed_user_idx"
  ON "public"."order_confirmations" ("user_id", "cart_id")
  WHERE "consumed_at" IS NULL;
--> statement-breakpoint

-- Ensure every confirmation belongs to the owner of the referenced cart.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_confirmation_owner"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_cart_user_id uuid;
BEGIN
  SELECT c."user_id" INTO v_cart_user_id
    FROM "public"."carts" c
   WHERE c."id" = NEW."cart_id";

  IF v_cart_user_id IS NULL THEN
    RAISE EXCEPTION 'cart % not found for order confirmation %', NEW."cart_id", NEW."id"
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_cart_user_id IS DISTINCT FROM NEW."user_id" THEN
    RAISE EXCEPTION 'order confirmation user % does not match cart owner %', NEW."user_id", v_cart_user_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "order_confirmations_guard_owner" ON "public"."order_confirmations";
--> statement-breakpoint
CREATE TRIGGER "order_confirmations_guard_owner"
BEFORE INSERT ON "public"."order_confirmations"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_confirmation_owner"();
--> statement-breakpoint

-- Changing security-relevant profile fields invalidates all unconsumed
-- confirmations (and their cascaded approval rows) for that user.
CREATE OR REPLACE FUNCTION "public"."twiggy_invalidate_confirmations_on_profile_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dietary_preference" IS DISTINCT FROM OLD."dietary_preference"
     OR NEW."allergens" IS DISTINCT FROM OLD."allergens"
     OR NEW."delivery_address" IS DISTINCT FROM OLD."delivery_address"
     OR NEW."city" IS DISTINCT FROM OLD."city" THEN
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
AFTER UPDATE OF "dietary_preference", "allergens", "delivery_address", "city" ON "public"."user_profiles"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_invalidate_confirmations_on_profile_change"();
--> statement-breakpoint

-- Order confirmation approvals are strictly bound to their confirmation's owner,
-- exact snapshot hash and unexpired/unconsumed state. They are immutable after
-- issuance and cannot be deleted once the confirmation has been consumed.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_confirmation_approval"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_conf RECORD;
  v_total_paise text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'order confirmation approval % is immutable', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM "public"."order_confirmations" oc
       WHERE oc."id" = OLD."confirmation_id"
         AND oc."consumed_at" IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'approval % for consumed confirmation % cannot be deleted', OLD."id", OLD."confirmation_id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  SELECT oc."user_id", oc."snapshot_hash", oc."consumed_at", oc."expires_at", oc."preview_snapshot"
    INTO v_conf
    FROM "public"."order_confirmations" oc
   WHERE oc."id" = NEW."confirmation_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order confirmation % not found for approval', NEW."confirmation_id"
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_conf."user_id" IS DISTINCT FROM NEW."user_id" THEN
    RAISE EXCEPTION 'approval user % does not match confirmation owner %', NEW."user_id", v_conf."user_id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_conf."consumed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'cannot approve already consumed confirmation %', NEW."confirmation_id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_conf."expires_at" <= clock_timestamp() THEN
    RAISE EXCEPTION 'cannot approve expired confirmation %', NEW."confirmation_id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_conf."snapshot_hash" IS NULL OR v_conf."snapshot_hash" IS DISTINCT FROM NEW."snapshot_hash" THEN
    RAISE EXCEPTION 'approval snapshot hash does not match confirmation %', NEW."confirmation_id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."kind" = 'HIGH_VALUE' THEN
    v_total_paise := v_conf."preview_snapshot"->>'total_paise';
    IF v_total_paise IS NULL
       OR v_total_paise !~ '^[0-9]+$'
       OR v_total_paise::bigint <= 200000
       OR COALESCE((v_conf."preview_snapshot"->>'high_value_acknowledgement_required')::boolean, false) = false THEN
      RAISE EXCEPTION 'HIGH_VALUE approval is only permitted for totals strictly above 200000 paise'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "order_confirmation_approvals_guard" ON "public"."order_confirmation_approvals";
--> statement-breakpoint
CREATE TRIGGER "order_confirmation_approvals_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "public"."order_confirmation_approvals"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_confirmation_approval"();
--> statement-breakpoint

-- Cart items may only be mutated while the parent cart is ACTIVE. Direct deletes
-- on non-active carts are blocked; cascade deletes triggered by deleting the
-- parent cart row are allowed.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_cart_item_active_cart"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_cart_id uuid;
  v_status "public"."cart_status";
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_cart_id := OLD."cart_id";
    SELECT c."status" INTO v_status FROM "public"."carts" c WHERE c."id" = v_cart_id;
    IF NOT FOUND THEN
      RETURN OLD;
    END IF;
    IF v_status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'cannot modify items on % cart %', v_status, v_cart_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  v_cart_id := NEW."cart_id";
  SELECT c."status" INTO v_status FROM "public"."carts" c WHERE c."id" = v_cart_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cart % not found', v_cart_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'cannot modify items on % cart %', v_status, v_cart_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cart_items_guard_active_cart" ON "public"."cart_items";
--> statement-breakpoint
CREATE TRIGGER "cart_items_guard_active_cart"
BEFORE INSERT OR UPDATE OR DELETE ON "public"."cart_items"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_cart_item_active_cart"();
--> statement-breakpoint

-- When order_items.dish_id is non-null, the dish must belong to the order's restaurant.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_item_restaurant"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dish_id" IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM "public"."orders" o
      JOIN "public"."dishes" d ON d."id" = NEW."dish_id"
     WHERE o."id" = NEW."order_id"
       AND o."restaurant_id" = d."restaurant_id"
  ) THEN
    RAISE EXCEPTION 'dish % does not belong to the restaurant of order %', NEW."dish_id", NEW."order_id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "order_items_guard_restaurant" ON "public"."order_items";
--> statement-breakpoint
CREATE TRIGGER "order_items_guard_restaurant"
BEFORE INSERT OR UPDATE OF "order_id", "dish_id" ON "public"."order_items"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_item_restaurant"();
