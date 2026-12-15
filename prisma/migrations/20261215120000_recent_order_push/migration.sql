CREATE TABLE "OrderPushSettings" (
  "id" INTEGER PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "todayNew" BOOLEAN NOT NULL DEFAULT true,
  "tomorrowNew" BOOLEAN NOT NULL DEFAULT true,
  "cancellation" BOOLEAN NOT NULL DEFAULT true,
  "change" BOOLEAN NOT NULL DEFAULT true
);
INSERT INTO "OrderPushSettings" DEFAULT VALUES;

CREATE TABLE "OrderPushEvent" (
  "id" BIGSERIAL PRIMARY KEY,
  "orderNumber" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimedAt" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "failureReason" TEXT,
  "payload" JSONB NOT NULL,
  "sentCount" INTEGER NOT NULL DEFAULT 0,
  "failedCount" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "OrderPushEvent_status_occurredAt_idx" ON "OrderPushEvent" ("status", "occurredAt");
CREATE UNIQUE INDEX "OrderPushEvent_first_order_idx" ON "OrderPushEvent" ("orderNumber") WHERE "eventType" = 'NEW';
ALTER TABLE "OrderPushSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrderPushEvent" ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION order_push_zone(city TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public AS $$
  SELECT CASE city
    WHEN '吉隆坡' THEN 'Asia/Kuala_Lumpur'
    WHEN '龙目岛' THEN 'Asia/Makassar'
    WHEN '曼谷' THEN 'Asia/Bangkok'
    WHEN '苏梅' THEN 'Asia/Bangkok'
  END
$$;

CREATE FUNCTION order_push_text(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT btrim(regexp_replace(coalesce(value, ''), '[[:space:]]+', ' ', 'g'))
$$;

CREATE FUNCTION order_push_public_value(value TEXT, private_values TEXT[]) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE
  cleaned TEXT := public.order_push_text(value);
  private_value TEXT;
BEGIN
  FOREACH private_value IN ARRAY private_values LOOP
    IF char_length(private_value) > 0 AND strpos(lower(cleaned), lower(private_value)) > 0 THEN
      RETURN '请查看订单详情';
    END IF;
  END LOOP;
  cleaned := regexp_replace(cleaned, '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}', '[已隐藏]', 'g');
  cleaned := regexp_replace(cleaned, '[+]?([0-9][ ()/.-]*){7,}', '[已隐藏]', 'g');
  RETURN coalesce(nullif(left(cleaned, 78), ''), '未填');
END;
$$;

CREATE FUNCTION capture_recent_order_push() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_at TIMESTAMPTZ := clock_timestamp();
  new_zone TEXT := public.order_push_zone(NEW.city);
  old_zone TEXT;
  new_time TIMESTAMP := (NEW."pickupDateTime" AT TIME ZONE 'UTC') AT TIME ZONE new_zone;
  old_time TIMESTAMP;
  new_offset INTEGER := new_time::date - (event_at AT TIME ZONE new_zone)::date;
  old_offset INTEGER;
  new_display TEXT;
  old_display TEXT;
  options public."OrderPushSettings"%ROWTYPE;
  event_type TEXT;
  title TEXT;
  body TEXT;
  before_fields JSONB;
  after_fields JSONB;
  field RECORD;
  before_value TEXT;
  after_value TEXT;
  private_values TEXT[];
  changes TEXT[] := ARRAY[]::TEXT[];
  time_changed BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    old_zone := public.order_push_zone(OLD.city);
    old_time := (OLD."pickupDateTime" AT TIME ZONE 'UTC') AT TIME ZONE old_zone;
    old_offset := old_time::date - (event_at AT TIME ZONE old_zone)::date;
  END IF;
  IF NOT coalesce(new_offset IN (0, 1), false) AND NOT coalesce(old_offset IN (0, 1), false) THEN
    RETURN NEW;
  END IF;

  new_display := coalesce(to_char(new_time, 'FMMM"月"FMDD"日" HH24:MI'), NEW."serviceDate" || '（当地时间待确认）');
  IF TG_OP = 'UPDATE' THEN
    old_display := coalesce(to_char(old_time, 'FMMM"月"FMDD"日" HH24:MI'), OLD."serviceDate" || '（当地时间待确认）');
  END IF;
  SELECT * INTO STRICT options FROM public."OrderPushSettings" WHERE id = 1;
  private_values := ARRAY[public.order_push_text(NEW."passengerName"), public.order_push_text(NEW."passengerPhone")];
  body := '订单号：' || NEW."platformOrderNumber";

  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'CANCELLED' OR NOT coalesce((new_offset = 0 AND options."todayNew") OR (new_offset = 1 AND options."tomorrowNew"), false) THEN
      RETURN NEW;
    END IF;
    event_type := 'NEW';
    title := CASE new_offset WHEN 0 THEN '当日新增订单' ELSE '次日新增订单' END;
    body := concat_ws(E'\n', body, '用车时间：' || new_display,
      '车型：' || public.order_push_public_value(NEW."platformVehicleType", private_values),
      '人数：' || (NEW.adults + NEW.children) || '人',
      public.order_push_public_value(NEW."pickupAddress", private_values) || ' → ' ||
      public.order_push_public_value(NEW."dropoffAddress", private_values));
  ELSIF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' THEN
    IF NOT options.cancellation THEN RETURN NEW; END IF;
    event_type := 'CANCELLED';
    title := '订单取消';
    body := concat_ws(E'\n', body, '原用车时间：' || old_display, '请及时同步车队。');
  ELSIF NEW.status <> 'CANCELLED' AND options.change THEN
    time_changed := NEW."pickupDateTime" IS DISTINCT FROM OLD."pickupDateTime"
      OR new_time IS DISTINCT FROM old_time;
    IF time_changed THEN
      changes := array_append(changes, '原时间：' || old_display || E'\n新时间：' || new_display);
    END IF;
    IF NEW.city <> OLD.city THEN
      changes := array_append(changes, '服务城市已变更');
    END IF;
    private_values := private_values || ARRAY[public.order_push_text(OLD."passengerName"), public.order_push_text(OLD."passengerPhone")];
    before_fields := to_jsonb(OLD);
    after_fields := to_jsonb(NEW);

    FOR field IN SELECT * FROM (VALUES
      ('pickupAddress', '上车地址', true),
      ('dropoffAddress', '下车地址', true),
      ('platformVehicleType', '车型', true),
      ('seatCount', '座位数', true),
      ('adults', '成人数', true),
      ('children', '儿童数', true),
      ('passengerName', '乘客姓名', false),
      ('passengerPhone', '联系电话', false),
      ('flightNumber', '航班号', true),
      ('luggage', '行李件数', true),
      ('customerLargeLuggageCount', '大件行李数', true),
      ('customerCarryOnCount', '手提行李数', true),
      ('customerStrollerCount', '婴儿车数量', true),
      ('customerBulkyItems', '特殊大件物品', false),
      ('childSeatLine', '儿童座椅要求', false),
      ('meetGreetLine', '举牌要求', false),
      ('otherNotes', '其他服务要求', false)
    ) AS fields(key, label, show_value) LOOP
      before_value := public.order_push_text(before_fields ->> field.key);
      after_value := public.order_push_text(after_fields ->> field.key);
      IF field.key = 'passengerPhone' AND before_value ~ '^[+0-9 ()./-]+$' AND after_value ~ '^[+0-9 ()./-]+$'
        AND regexp_replace(before_value, '[^0-9]', '', 'g') = regexp_replace(after_value, '[^0-9]', '', 'g') THEN
        CONTINUE;
      END IF;
      IF before_value = after_value THEN CONTINUE; END IF;
      IF field.show_value THEN
        changes := array_append(changes, field.label || '：' ||
          public.order_push_public_value(before_value, private_values) || ' → ' ||
          public.order_push_public_value(after_value, private_values));
      ELSE
        changes := array_append(changes, field.label || '已变更');
      END IF;
    END LOOP;

    IF cardinality(changes) = 0 THEN RETURN NEW; END IF;
    IF time_changed THEN
      event_type := 'TIME_CHANGED';
      title := '用车时间变更';
    ELSE
      event_type := 'DETAILS_CHANGED';
      title := '订单资料变更';
    END IF;
    body := body || E'\n' || array_to_string(changes, E'\n');
    IF char_length(body) > 650 THEN body := left(body, 630) || E'\n其他改动请查看订单详情。'; END IF;
  ELSE
    RETURN NEW;
  END IF;

  INSERT INTO public."OrderPushEvent" ("orderNumber", "eventType", "occurredAt", payload)
  VALUES (NEW."platformOrderNumber", event_type, event_at AT TIME ZONE 'UTC',
    jsonb_build_object('title', '【' || NEW.city || '｜' || title || '】', 'body', body, 'url', '/orders/' || NEW.id))
  ON CONFLICT ("orderNumber") WHERE "eventType" = 'NEW' DO NOTHING;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- The order remains writable if event capture encounters a deployment fault.
  RAISE WARNING 'Recent order push event capture failed (SQLSTATE %)', SQLSTATE;
  RETURN NEW;
END;
$$;

-- No scan or backfill. OLD/NEW are the database row versions, so repeated or
-- overlapping writes of the same values cannot generate another event.
CREATE TRIGGER recent_order_push
AFTER INSERT OR UPDATE OF "pickupDateTime", "serviceDate", "city", "status",
  "pickupAddress", "dropoffAddress", "platformVehicleType", "seatCount", "adults", "children",
  "passengerName", "passengerPhone", "flightNumber", "luggage", "childSeatLine", "meetGreetLine", "otherNotes",
  "customerLargeLuggageCount", "customerCarryOnCount", "customerStrollerCount", "customerBulkyItems"
ON "Order" FOR EACH ROW EXECUTE FUNCTION capture_recent_order_push();
