-- Who may do what in the office. The owner can make more roles in the panel.
CREATE TABLE permissions (name text PRIMARY KEY, about text NOT NULL, sort int NOT NULL);
INSERT INTO permissions VALUES ('orders','See orders, give riders, cancel',1),('customers','See customers and reviews',2),('block','Block customers',3),('issues','Answer complaints',4),('refunds','Give money back',5),('restaurants','Approve and change restaurants',6),('riders','Approve and pause riders',7),('offers','Coupons and messages',8),('money','Payouts, reports, commission',9),('staff','Logins and roles',10),('settings','Settings of the platform',11),('audit','Read the activity log',12),('system','Errors and health of the system',13);
CREATE TABLE roles (name text PRIMARY KEY CHECK (name ~ '^[a-z0-9-]{2,30}$'), title text NOT NULL, builtin boolean NOT NULL DEFAULT false);
INSERT INTO roles VALUES ('owner','Owner',true),('manager','Manager',true),('support','Support',true);
CREATE TABLE role_permissions (role text NOT NULL REFERENCES roles(name) ON DELETE CASCADE, permission text NOT NULL REFERENCES permissions(name), PRIMARY KEY (role, permission));
INSERT INTO role_permissions SELECT 'owner', name FROM permissions;
INSERT INTO role_permissions SELECT 'manager', name FROM permissions WHERE name NOT IN ('money','staff','settings','system');
INSERT INTO role_permissions SELECT 'support', unnest(ARRAY['orders','customers','issues']);
ALTER TABLE staff DROP CONSTRAINT staff_role_check, ADD FOREIGN KEY (role) REFERENCES roles(name);

-- Crashes of the server and of the apps, the same one counted once.
CREATE TABLE errors (hash text PRIMARY KEY, source text NOT NULL, message text NOT NULL, stack text NOT NULL DEFAULT '', version text NOT NULL DEFAULT '', count int NOT NULL DEFAULT 1, first_at timestamptz NOT NULL DEFAULT now(), last_at timestamptz NOT NULL DEFAULT now(), done boolean NOT NULL DEFAULT false);
CREATE INDEX errors_recent ON errors (last_at DESC) WHERE NOT done;

-- Restaurants and riders can leave too; the stores ask for it.
ALTER TABLE restaurants DROP CONSTRAINT restaurants_phone_check, ADD CONSTRAINT restaurants_phone_check CHECK (phone ~ '^([6-9][0-9]{9}|deleted-[0-9]+)$');
ALTER TABLE riders DROP CONSTRAINT riders_phone_check, ADD CONSTRAINT riders_phone_check CHECK (phone ~ '^([6-9][0-9]{9}|deleted-[0-9]+)$');

-- Money and history can never be deleted, not by a bug and not by a wrong command. What was written down once is corrected with a new line.
CREATE FUNCTION keep_forever() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '% on % is not allowed: this is a permanent record', TG_OP, TG_TABLE_NAME; END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['orders','order_items','order_events','payouts','adjustments','wallet','audit_log','restaurants','riders','users'] LOOP
    EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION keep_forever()', t);
    EXECUTE format('CREATE TRIGGER keep_table BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION keep_forever()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['order_items','order_events','payouts','wallet','audit_log'] LOOP
    EXECUTE format('CREATE TRIGGER keep_values BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION keep_forever()', t);
  END LOOP;
END $$;
