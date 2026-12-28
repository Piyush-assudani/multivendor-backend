CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());

-- Office logins. Customers, restaurants and riders log in with their phone number instead.
CREATE TABLE staff (
  id bigserial PRIMARY KEY, name text NOT NULL, email text NOT NULL, password_hash text NOT NULL, role text NOT NULL CHECK (role IN ('owner','manager','support')),
  active boolean NOT NULL DEFAULT true, must_change boolean NOT NULL DEFAULT false, last_login_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX staff_email ON staff (lower(email));

CREATE TABLE users (id bigserial PRIMARY KEY, phone text NOT NULL UNIQUE, name text NOT NULL DEFAULT '', blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE addresses (
  id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), label text NOT NULL, name text NOT NULL, phone text NOT NULL, line1 text NOT NULL,
  area text NOT NULL, landmark text NOT NULL DEFAULT '', lat double precision NOT NULL, lng double precision NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX addresses_user ON addresses (user_id);

-- opens and closes are minutes after midnight in India. closes may be smaller than opens for a kitchen that works past midnight.
CREATE TABLE restaurants (
  id bigserial PRIMARY KEY, phone text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','live','rejected','paused')), reason text NOT NULL DEFAULT '',
  name text NOT NULL DEFAULT '', owner_name text NOT NULL DEFAULT '', about text NOT NULL DEFAULT '', image text NOT NULL DEFAULT '', cuisines text[] NOT NULL DEFAULT '{}', pure_veg boolean NOT NULL DEFAULT false,
  address text NOT NULL DEFAULT '', area text NOT NULL DEFAULT '', lat double precision, lng double precision, fssai text NOT NULL DEFAULT '', gstin text NOT NULL DEFAULT '', upi text NOT NULL DEFAULT '',
  price_for_two int NOT NULL DEFAULT 300, prep_minutes int NOT NULL DEFAULT 20, min_order int NOT NULL DEFAULT 0, packing_fee int NOT NULL DEFAULT 0,
  open boolean NOT NULL DEFAULT false, paused_until timestamptz, opens int NOT NULL DEFAULT 600, closes int NOT NULL DEFAULT 1380,
  commission_bps int NOT NULL DEFAULT 1800 CHECK (commission_bps BETWEEN 0 AND 5000), stars int NOT NULL DEFAULT 0, reviews int NOT NULL DEFAULT 0, sold int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('pending','live') OR (lat IS NOT NULL AND lng IS NOT NULL AND name <> '')));
CREATE INDEX restaurants_live ON restaurants (sold DESC) WHERE status = 'live';
CREATE INDEX restaurants_text ON restaurants USING gin (name gin_trgm_ops);

CREATE TABLE sections (id bigserial PRIMARY KEY, restaurant_id bigint NOT NULL REFERENCES restaurants(id), name text NOT NULL, sort int NOT NULL DEFAULT 0, UNIQUE (restaurant_id, name));
-- options: [{ name, min, max, items: [{ name, price }] }]. A size is a group with min 1 and max 1; price is added to the price of the dish.
CREATE TABLE dishes (
  id bigserial PRIMARY KEY, restaurant_id bigint NOT NULL REFERENCES restaurants(id), section_id bigint NOT NULL REFERENCES sections(id), name text NOT NULL, about text NOT NULL DEFAULT '', image text NOT NULL DEFAULT '',
  diet text NOT NULL CHECK (diet IN ('veg','egg','nonveg')), price int NOT NULL CHECK (price > 0), options jsonb NOT NULL DEFAULT '[]', available boolean NOT NULL DEFAULT true, star boolean NOT NULL DEFAULT false,
  sold int NOT NULL DEFAULT 0, sort int NOT NULL DEFAULT 0, deleted_at timestamptz);
CREATE INDEX dishes_menu ON dishes (restaurant_id, section_id, sort) WHERE deleted_at IS NULL;
CREATE INDEX dishes_text ON dishes USING gin (name gin_trgm_ops) WHERE deleted_at IS NULL;

CREATE TABLE riders (
  id bigserial PRIMARY KEY, phone text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','live','rejected','paused')), reason text NOT NULL DEFAULT '',
  name text NOT NULL DEFAULT '', vehicle text NOT NULL DEFAULT 'Bike', plate text NOT NULL DEFAULT '', licence text NOT NULL DEFAULT '', upi text NOT NULL DEFAULT '',
  online boolean NOT NULL DEFAULT false, lat double precision, lng double precision, seen_at timestamptz, stars int NOT NULL DEFAULT 0, reviews int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());

-- Without a restaurant the platform gives the discount, otherwise that restaurant does.
CREATE TABLE coupons (
  id bigserial PRIMARY KEY, restaurant_id bigint REFERENCES restaurants(id), code text NOT NULL, title text NOT NULL, type text NOT NULL CHECK (type IN ('flat','percent','delivery')), value int NOT NULL DEFAULT 0 CHECK (value > 0 OR type = 'delivery'),
  max_discount int NOT NULL DEFAULT 0, min_order int NOT NULL DEFAULT 0, first_order boolean NOT NULL DEFAULT false, per_user int NOT NULL DEFAULT 0, usage_limit int NOT NULL DEFAULT 0, used int NOT NULL DEFAULT 0, ends_at timestamptz, active boolean NOT NULL DEFAULT true);
CREATE UNIQUE INDEX coupons_code ON coupons (COALESCE(restaurant_id, 0), code);

CREATE TABLE payouts (
  id bigserial PRIMARY KEY, restaurant_id bigint REFERENCES restaurants(id), rider_id bigint REFERENCES riders(id), amount int NOT NULL, orders int NOT NULL, reference text NOT NULL, paid_by text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
  CHECK ((restaurant_id IS NULL) <> (rider_id IS NULL)));

CREATE TABLE orders (
  id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), restaurant_id bigint NOT NULL REFERENCES restaurants(id), rider_id bigint REFERENCES riders(id), idem_key text NOT NULL,
  status text NOT NULL DEFAULT 'placed' CHECK (status IN ('placed','accepted','ready','picked','delivered','cancelled')), address jsonb NOT NULL, bill jsonb NOT NULL, total int NOT NULL,
  payment text NOT NULL CHECK (payment IN ('cash','upi_on_delivery')), coupon_id bigint REFERENCES coupons(id), note text NOT NULL DEFAULT '', code text NOT NULL, metres int NOT NULL, prep_minutes int NOT NULL, eta_at timestamptz NOT NULL,
  -- fixed when the order is placed, so a new commission never changes old orders
  commission int NOT NULL, commission_gst int NOT NULL, restaurant_due int NOT NULL, rider_pay int NOT NULL, cash_taken int NOT NULL DEFAULT 0,
  cancel_reason text NOT NULL DEFAULT '', cancelled_by text NOT NULL DEFAULT '', restaurant_payout bigint REFERENCES payouts(id), rider_payout bigint REFERENCES payouts(id),
  placed_at timestamptz NOT NULL DEFAULT now(), accepted_at timestamptz, ready_at timestamptz, picked_at timestamptz, delivered_at timestamptz, UNIQUE (user_id, idem_key));
CREATE INDEX orders_user ON orders (user_id, id DESC);
CREATE INDEX orders_restaurant ON orders (restaurant_id, id DESC);
CREATE INDEX orders_rider ON orders (rider_id, id DESC) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_open ON orders (id) WHERE status IN ('placed','accepted','ready','picked');
CREATE INDEX orders_placed ON orders (placed_at);
-- a rider carries one order at a time, whatever the app does
CREATE UNIQUE INDEX orders_one_per_rider ON orders (rider_id) WHERE rider_id IS NOT NULL AND status IN ('accepted','ready','picked');

CREATE TABLE order_items (id bigserial PRIMARY KEY, order_id bigint NOT NULL REFERENCES orders(id), dish_id bigint NOT NULL REFERENCES dishes(id), name text NOT NULL, diet text NOT NULL, choices jsonb NOT NULL DEFAULT '[]', price int NOT NULL, qty int NOT NULL, total int NOT NULL);
CREATE INDEX order_items_order ON order_items (order_id);
CREATE TABLE order_events (id bigserial PRIMARY KEY, order_id bigint NOT NULL REFERENCES orders(id), status text NOT NULL, actor text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now());
CREATE INDEX order_events_order ON order_events (order_id);
CREATE TABLE declined (order_id bigint NOT NULL REFERENCES orders(id), rider_id bigint NOT NULL REFERENCES riders(id), PRIMARY KEY (order_id, rider_id));

CREATE TABLE reviews (order_id bigint PRIMARY KEY REFERENCES orders(id), restaurant_id bigint NOT NULL REFERENCES restaurants(id), user_id bigint NOT NULL REFERENCES users(id), stars int NOT NULL CHECK (stars BETWEEN 1 AND 5), rider_stars int CHECK (rider_stars BETWEEN 1 AND 5), text text NOT NULL DEFAULT '', reply text NOT NULL DEFAULT '', hidden boolean NOT NULL DEFAULT false, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX reviews_restaurant ON reviews (restaurant_id, at DESC);
CREATE TABLE favorites (user_id bigint NOT NULL REFERENCES users(id), restaurant_id bigint NOT NULL REFERENCES restaurants(id), PRIMARY KEY (user_id, restaurant_id));
CREATE TABLE audit_log (id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL, entity text NOT NULL, entity_id text NOT NULL DEFAULT '', summary text NOT NULL DEFAULT '', change jsonb, ip text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now());

CREATE FUNCTION is_open(r restaurants) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT r.status = 'live' AND r.open AND (r.paused_until IS NULL OR r.paused_until < now()) AND CASE WHEN r.opens <= r.closes THEN m >= r.opens AND m < r.closes ELSE m >= r.opens OR m < r.closes END
  FROM (SELECT (extract(hour FROM t) * 60 + extract(minute FROM t))::int m FROM (SELECT now() AT TIME ZONE 'Asia/Kolkata' t) x) y $$;
-- Straight line times 1.3, which is close to the way by road inside a town.
CREATE FUNCTION metres(a_lat double precision, a_lng double precision, b_lat double precision, b_lng double precision) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT (1.3 * 12742000 * asin(sqrt(least(1, power(sin(radians(b_lat - a_lat) / 2), 2) + cos(radians(a_lat)) * cos(radians(b_lat)) * power(sin(radians(b_lng - a_lng) / 2), 2)))))::int $$;
