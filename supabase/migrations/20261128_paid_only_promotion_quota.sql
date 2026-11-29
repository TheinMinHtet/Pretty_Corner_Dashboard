-- ==============================================================
-- Pretty Corner: Paid-Only Promotion Quota Accounting
-- Migration: 20261128_paid_only_promotion_quota.sql
-- ==============================================================

CREATE OR REPLACE FUNCTION create_storefront_order_transaction(p_payload JSONB)
RETURNS JSONB AS $$
DECLARE
  v_order_id TEXT;
  v_customer_name TEXT;
  v_phone TEXT;
  v_delivery_address TEXT;
  v_landmark_note TEXT;
  v_total_amount INT;
  v_payment_method TEXT;
  v_payment_status TEXT;
  v_fulfillment_status TEXT;
  v_promo_code TEXT;
  v_discount_amount INT;
  v_items JSONB;
  v_item JSONB;
  v_prod_id UUID;
  v_prod_name TEXT;
  v_prod_sku TEXT;
  v_unit_price INT;
  v_qty INT;
  v_item_total INT;
  v_img TEXT;
  v_item_discount INT;
  v_curr_stock INT;
  v_new_stock INT;
  v_promo_id UUID;
  v_promo_active BOOLEAN;
  v_promo_out_of_stock BOOLEAN;
  v_promo_usage_count INT;
  v_promo_limit INT;
BEGIN
  v_order_id := p_payload->>'id';
  v_customer_name := p_payload->>'customerName';
  v_phone := p_payload->>'phone';
  v_delivery_address := p_payload->>'deliveryAddress';
  v_landmark_note := p_payload->>'landmarkNote';
  v_total_amount := (p_payload->>'total')::INT;
  v_payment_method := p_payload->>'paymentMethod';
  v_payment_status := COALESCE(p_payload->>'paymentStatus', 'pending');
  v_fulfillment_status := COALESCE(p_payload->>'fulfillmentStatus', 'pending_review');
  v_promo_code := p_payload->>'promoCode';
  v_discount_amount := COALESCE((p_payload->>'discountAmount')::INT, 0);
  v_items := p_payload->'items';

  IF v_items IS NULL OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'ORDER_EMPTY: An order must contain at least one item';
  END IF;

  -- 1. Promotion validation & Paid-only quota reservation
  IF v_promo_code IS NOT NULL AND TRIM(v_promo_code) <> '' THEN
    SELECT id, is_active, COALESCE(is_out_of_stock, FALSE), usage_count, usage_limit
    INTO v_promo_id, v_promo_active, v_promo_out_of_stock, v_promo_usage_count, v_promo_limit
    FROM promotions
    WHERE UPPER(TRIM(code)) = UPPER(TRIM(v_promo_code))
    FOR UPDATE;

    IF v_promo_id IS NOT NULL THEN
      IF NOT v_promo_active OR v_promo_out_of_stock THEN
        RAISE EXCEPTION 'PROMOTION_INACTIVE: Promotion % is not active or out of stock', v_promo_code;
      END IF;
      IF v_promo_limit IS NOT NULL AND v_promo_usage_count >= v_promo_limit THEN
        RAISE EXCEPTION 'PROMOTION_EXHAUSTED: Promotion % has reached its usage limit', v_promo_code;
      END IF;

      -- Only consume quota immediately if order starts in Paid state
      IF LOWER(TRIM(v_payment_status)) = 'paid' THEN
        UPDATE promotions
        SET usage_count = usage_count + 1,
            updated_at = NOW()
        WHERE id = v_promo_id;
      END IF;
    END IF;
  END IF;

  -- 2. Insert Order Header
  INSERT INTO orders (
    id,
    customer_name,
    phone,
    delivery_address,
    landmark_note,
    total_amount,
    payment_method,
    payment_status,
    fulfillment_status,
    promo_code,
    discount_amount,
    created_at,
    updated_at
  ) VALUES (
    v_order_id,
    v_customer_name,
    v_phone,
    v_delivery_address,
    v_landmark_note,
    v_total_amount,
    v_payment_method,
    v_payment_status,
    v_fulfillment_status,
    v_promo_code,
    v_discount_amount,
    NOW(),
    NOW()
  );

  -- 2b. Automatically upsert persistent customer profile
  PERFORM upsert_customer_from_order(
    v_customer_name,
    v_phone,
    v_delivery_address,
    NULL,
    'Yangon',
    v_landmark_note,
    v_total_amount,
    NOW()
  );

  -- 3. Iterate through items, lock product row, check stock, decrement, log ledger, insert order_item
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_prod_id := NULL;
    IF (v_item->>'productId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_prod_id := (v_item->>'productId')::UUID;
    END IF;

    v_prod_name := v_item->>'name';
    v_unit_price := (v_item->>'price')::INT;
    v_qty := (v_item->>'quantity')::INT;
    v_item_total := v_unit_price * v_qty;
    v_img := v_item->>'image';
    v_item_discount := COALESCE((v_item->>'discountAmount')::INT, 0);

    IF v_prod_id IS NOT NULL THEN
      SELECT name, COALESCE('PC-' || UPPER(REPLACE(slug, '-', '')), 'PC-SKU'), stock_quantity
      INTO v_prod_name, v_prod_sku, v_curr_stock
      FROM products
      WHERE id = v_prod_id
      FOR UPDATE;
    ELSE
      SELECT id, name, COALESCE('PC-' || UPPER(REPLACE(slug, '-', '')), 'PC-SKU'), stock_quantity
      INTO v_prod_id, v_prod_name, v_prod_sku, v_curr_stock
      FROM products
      WHERE slug = v_item->>'productId' OR name = v_item->>'name'
      LIMIT 1
      FOR UPDATE;
    END IF;

    IF v_prod_id IS NOT NULL THEN
      IF v_curr_stock < v_qty THEN
        RAISE EXCEPTION 'INSUFFICIENT_STOCK: % (available: %, requested: %)', v_prod_name, v_curr_stock, v_qty;
      END IF;

      v_new_stock := v_curr_stock - v_qty;

      UPDATE products
      SET stock_quantity = v_new_stock,
          updated_at = NOW()
      WHERE id = v_prod_id;

      INSERT INTO inventory_adjustments (
        id,
        product_id,
        product_name,
        sku,
        type,
        quantity,
        previous_stock,
        new_stock,
        reason,
        performed_by,
        created_at
      ) VALUES (
        gen_random_uuid(),
        v_prod_id,
        v_prod_name,
        v_prod_sku,
        'decrease',
        v_qty,
        v_curr_stock,
        v_new_stock,
        'Storefront Order ' || v_order_id,
        COALESCE(v_customer_name, 'Customer'),
        NOW()
      );
    END IF;

    INSERT INTO order_items (
      id,
      order_id,
      product_id,
      product_name,
      unit_price,
      quantity,
      item_total,
      product_image,
      discount_amount,
      created_at
    ) VALUES (
      gen_random_uuid(),
      v_order_id,
      v_prod_id,
      v_prod_name,
      v_unit_price,
      v_qty,
      v_item_total,
      v_img,
      v_item_discount,
      NOW()
    );
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'orderId', v_order_id
  );
END;
$$ LANGUAGE plpgsql;
