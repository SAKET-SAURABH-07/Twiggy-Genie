-- Business rules that are clearer as database triggers than as application-only checks.

-- Order lifecycle: created as PLACED; only the linear forward path is allowed,
-- and cancellation is permitted only from PLACED or ACCEPTED (before preparation).
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_status"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PLACED' THEN
      RAISE EXCEPTION 'orders must be created with status PLACED (got %)', NEW."status"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT (
      (OLD."status" = 'PLACED' AND NEW."status" IN ('ACCEPTED', 'CANCELLED')) OR
      (OLD."status" = 'ACCEPTED' AND NEW."status" IN ('PREPARING', 'CANCELLED')) OR
      (OLD."status" = 'PREPARING' AND NEW."status" = 'OUT_FOR_DELIVERY') OR
      (OLD."status" = 'OUT_FOR_DELIVERY' AND NEW."status" = 'DELIVERED')
    ) THEN
      RAISE EXCEPTION 'invalid order status transition: % -> %', OLD."status", NEW."status"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "orders_guard_status" ON "public"."orders";
--> statement-breakpoint
CREATE TRIGGER "orders_guard_status"
BEFORE INSERT OR UPDATE OF "status" ON "public"."orders"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_status"();
--> statement-breakpoint

-- Cart version is incremented by the database on every cart item change so that
-- order confirmations can reliably detect a stale preview.
CREATE OR REPLACE FUNCTION "public"."twiggy_bump_cart_version"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE "public"."carts"
       SET "version" = "version" + 1, "updated_at" = now()
     WHERE "id" = NEW."cart_id";
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE "public"."carts"
       SET "version" = "version" + 1, "updated_at" = now()
     WHERE "id" = OLD."cart_id";
  ELSE
    UPDATE "public"."carts"
       SET "version" = "version" + 1, "updated_at" = now()
     WHERE "id" = NEW."cart_id";
    IF NEW."cart_id" IS DISTINCT FROM OLD."cart_id" THEN
      UPDATE "public"."carts"
         SET "version" = "version" + 1, "updated_at" = now()
       WHERE "id" = OLD."cart_id";
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cart_items_bump_cart_version" ON "public"."cart_items";
--> statement-breakpoint
CREATE TRIGGER "cart_items_bump_cart_version"
AFTER INSERT OR UPDATE OR DELETE ON "public"."cart_items"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_bump_cart_version"();
--> statement-breakpoint

-- Changing the cart's restaurant or status also changes what a confirmation
-- would authorize, so it must invalidate earlier confirmations via the version.
-- A cart cannot be pointed at another restaurant while it still holds dishes
-- from the old one; callers must clear the items first.
CREATE OR REPLACE FUNCTION "public"."twiggy_bump_cart_version_on_cart_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id" THEN
    IF EXISTS (
      SELECT 1
        FROM "public"."cart_items" ci
        JOIN "public"."dishes" d ON d."id" = ci."dish_id"
       WHERE ci."cart_id" = NEW."id"
         AND d."restaurant_id" <> NEW."restaurant_id"
    ) THEN
      RAISE EXCEPTION 'cart % contains items from another restaurant', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
     OR NEW."status" IS DISTINCT FROM OLD."status" THEN
    NEW."version" := GREATEST(OLD."version", COALESCE(NEW."version", 0)) + 1;
    NEW."updated_at" := now();
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "carts_bump_version_on_change" ON "public"."carts";
--> statement-breakpoint
CREATE TRIGGER "carts_bump_version_on_change"
BEFORE UPDATE OF "restaurant_id", "status" ON "public"."carts"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_bump_cart_version_on_cart_update"();
--> statement-breakpoint

-- A cart may only contain dishes from the restaurant it belongs to.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_cart_item_restaurant"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM "public"."carts" c
      JOIN "public"."dishes" d ON d."id" = NEW."dish_id"
     WHERE c."id" = NEW."cart_id"
       AND c."restaurant_id" = d."restaurant_id"
  ) THEN
    RAISE EXCEPTION 'dish % does not belong to the restaurant of cart %', NEW."dish_id", NEW."cart_id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cart_items_guard_restaurant" ON "public"."cart_items";
--> statement-breakpoint
CREATE TRIGGER "cart_items_guard_restaurant"
BEFORE INSERT OR UPDATE OF "cart_id", "dish_id" ON "public"."cart_items"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_cart_item_restaurant"();
--> statement-breakpoint

-- The status history is an append-only audit trail. Rows may disappear only
-- through the ON DELETE CASCADE when their parent order is deleted.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_status_history"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     OR EXISTS (SELECT 1 FROM "public"."orders" o WHERE o."id" = OLD."order_id") THEN
    RAISE EXCEPTION 'order status history is append-only and cannot be changed or deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "order_status_history_guard" ON "public"."order_status_history";
--> statement-breakpoint
CREATE TRIGGER "order_status_history_guard"
BEFORE UPDATE OR DELETE ON "public"."order_status_history"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_status_history"();
--> statement-breakpoint

-- Order confirmations are immutable snapshots created unconsumed. Only the
-- one-time consumption fields (consumed_at, order_id) may be set, only at the
-- current time while the confirmation is unexpired and unconsumed; a consumed
-- confirmation can neither be re-consumed, edited nor deleted.
CREATE OR REPLACE FUNCTION "public"."twiggy_guard_order_confirmation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumed_at" IS NOT NULL OR NEW."order_id" IS NOT NULL THEN
      RAISE EXCEPTION 'order confirmation % must be created unconsumed', NEW."id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD."consumed_at" IS NOT NULL THEN
      RAISE EXCEPTION 'consumed order confirmation % cannot be deleted', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."consumed_at" IS NULL AND NEW."consumed_at" IS NOT NULL THEN
    IF OLD."expires_at" <= now() THEN
      RAISE EXCEPTION 'order confirmation % has expired', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."consumed_at" <> now() THEN
      RAISE EXCEPTION 'order confirmation % must be consumed at the current time', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."user_id" IS DISTINCT FROM OLD."user_id"
     OR NEW."cart_id" IS DISTINCT FROM OLD."cart_id"
     OR NEW."cart_version" IS DISTINCT FROM OLD."cart_version"
     OR NEW."preview_snapshot" IS DISTINCT FROM OLD."preview_snapshot"
     OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'order confirmation % snapshot fields are immutable', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."consumed_at" IS NOT NULL THEN
    IF NEW."consumed_at" IS DISTINCT FROM OLD."consumed_at"
       OR NEW."order_id" IS DISTINCT FROM OLD."order_id" THEN
      RAISE EXCEPTION 'order confirmation % has already been consumed', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "order_confirmations_guard" ON "public"."order_confirmations";
--> statement-breakpoint
CREATE TRIGGER "order_confirmations_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "public"."order_confirmations"
FOR EACH ROW EXECUTE FUNCTION "public"."twiggy_guard_order_confirmation"();
