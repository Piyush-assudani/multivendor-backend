-- Ready for real money: who pays when an order goes wrong, wallet, complaints, messages, orders for later.
ALTER TABLE users ADD CHECK (phone ~ '^([6-9][0-9]{9}|deleted-[0-9]+)$'), ADD COLUMN notices_seen_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE restaurants ADD CHECK (phone ~ '^[6-9][0-9]{9}$'), ADD COLUMN off_days int[] NOT NULL DEFAULT '{}', ADD COLUMN missed int NOT NULL DEFAULT 0, ADD COLUMN upi_changed_at timestamptz;
ALTER TABLE riders ADD CHECK (phone ~ '^[6-9][0-9]{9}$'), ADD COLUMN upi_changed_at timestamptz;

ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('scheduled','placed','accepted','ready','picked','delivered','cancelled')),
  -- asked_at: when the kitchen was asked. fault: who caused a cancelled order. upi_ref: a UPI payment the office still has to find in the bank.
  ADD COLUMN scheduled_for timestamptz, ADD COLUMN asked_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN cancelled_at timestamptz, ADD COLUMN fault text NOT NULL DEFAULT '' CHECK (fault IN ('','customer','restaurant','rider','platform')),
  ADD COLUMN upi_ref text NOT NULL DEFAULT '', ADD COLUMN upi_state text NOT NULL DEFAULT '' CHECK (upi_state IN ('','open','found','missing')), ADD COLUMN wrong_codes int NOT NULL DEFAULT 0, ADD COLUMN food_with bigint REFERENCES riders(id), ADD COLUMN problem text NOT NULL DEFAULT '', ADD COLUMN office_note text NOT NULL DEFAULT '', ADD COLUMN wallet int NOT NULL DEFAULT 0;
DROP INDEX orders_open;
CREATE INDEX orders_open ON orders (id) WHERE status IN ('scheduled','placed','accepted','ready','picked');
CREATE INDEX orders_delivered ON orders (delivered_at) WHERE status = 'delivered';
CREATE INDEX orders_unpaid_restaurant ON orders (restaurant_id) WHERE status = 'delivered' AND restaurant_payout IS NULL;
CREATE INDEX orders_unpaid_rider ON orders (rider_id) WHERE status = 'delivered' AND rider_payout IS NULL;
CREATE INDEX orders_upi ON orders (id) WHERE upi_state = 'open';
CREATE UNIQUE INDEX orders_upi_ref ON orders (upi_ref) WHERE upi_ref <> '';
CREATE INDEX payouts_restaurant ON payouts (restaurant_id, id DESC) WHERE restaurant_id IS NOT NULL;
CREATE INDEX payouts_rider ON payouts (rider_id, id DESC) WHERE rider_id IS NOT NULL;
CREATE INDEX coupons_restaurant ON coupons (restaurant_id) WHERE active;
CREATE INDEX restaurants_place ON restaurants (lat, lng) WHERE status = 'live';
CREATE INDEX riders_place ON riders (lat, lng) WHERE online;

-- Money outside the normal order: paid for cooked food that was cancelled, or taken off for a mistake.
CREATE TABLE adjustments (
  id bigserial PRIMARY KEY, order_id bigint REFERENCES orders(id), restaurant_id bigint REFERENCES restaurants(id), rider_id bigint REFERENCES riders(id), amount int NOT NULL CHECK (amount <> 0), reason text NOT NULL, actor text NOT NULL,
  payout_id bigint REFERENCES payouts(id), at timestamptz NOT NULL DEFAULT now(), CHECK ((restaurant_id IS NULL) <> (rider_id IS NULL)));
CREATE INDEX adjustments_restaurant ON adjustments (restaurant_id) WHERE restaurant_id IS NOT NULL;
CREATE INDEX adjustments_rider ON adjustments (rider_id) WHERE rider_id IS NOT NULL;

-- The customer's wallet is the sum of these lines.
CREATE TABLE wallet (id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), amount int NOT NULL CHECK (amount <> 0), kind text NOT NULL CHECK (kind IN ('use','back','refund','gift','closed')), reason text NOT NULL, order_id bigint REFERENCES orders(id), actor text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now());
CREATE INDEX wallet_user ON wallet (user_id, id DESC);

CREATE TABLE issues (
  id bigserial PRIMARY KEY, order_id bigint NOT NULL UNIQUE REFERENCES orders(id), user_id bigint NOT NULL REFERENCES users(id), kind text NOT NULL, text text NOT NULL DEFAULT '', photo text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')), reply text NOT NULL DEFAULT '', refund int NOT NULL DEFAULT 0, closed_by text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz);
CREATE INDEX issues_open ON issues (id) WHERE status = 'open';

-- Messages in the app. Without a person it is for everybody of that kind.
CREATE TABLE notices (id bigserial PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('customer','partner','rider')), person_id bigint, title text NOT NULL, text text NOT NULL DEFAULT '', order_id bigint REFERENCES orders(id), actor text NOT NULL DEFAULT 'auto', at timestamptz NOT NULL DEFAULT now());
CREATE INDEX notices_person ON notices (kind, person_id, id DESC);

DROP FUNCTION is_open(restaurants);
-- off_days: 0 is Sunday. A kitchen that works past midnight belongs to the day it opened on.
CREATE FUNCTION is_open_at(r restaurants, at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT r.status = 'live' AND r.open AND (r.paused_until IS NULL OR r.paused_until < at)
    AND CASE WHEN r.opens <= r.closes THEN m >= r.opens AND m < r.closes AND NOT d = ANY(r.off_days)
      ELSE (m >= r.opens AND NOT d = ANY(r.off_days)) OR (m < r.closes AND NOT ((d + 6) % 7) = ANY(r.off_days)) END
  FROM (SELECT (extract(hour FROM t) * 60 + extract(minute FROM t))::int m, extract(dow FROM t)::int d FROM (SELECT at AT TIME ZONE 'Asia/Kolkata' t) x) y $$;
CREATE FUNCTION is_open(r restaurants) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT is_open_at(r, now()) $$;
-- What must not be forgotten when somebody deletes an account and comes back. Only a keyed hash of the number is kept.
CREATE TABLE gone (phone_mac text PRIMARY KEY, refused int NOT NULL, ordered boolean NOT NULL, at timestamptz NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN refused int NOT NULL DEFAULT 0, ADD COLUMN ordered boolean NOT NULL DEFAULT false;
INSERT INTO settings (key, value) VALUES ('secret', to_jsonb(gen_random_uuid()::text || gen_random_uuid()::text));

-- A dish that comes back by itself, and the papers the office looks at before it says yes.
ALTER TABLE dishes ADD COLUMN back_at timestamptz;
CREATE INDEX dishes_back ON dishes (back_at) WHERE back_at IS NOT NULL;
ALTER TABLE restaurants ADD COLUMN paper text NOT NULL DEFAULT '';
ALTER TABLE riders ADD COLUMN paper text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN office_note text NOT NULL DEFAULT '';
