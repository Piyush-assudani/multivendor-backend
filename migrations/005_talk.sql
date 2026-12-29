-- Messages inside the apps. room is 'order:<id>' between a customer and the rider, or 'help:<kind>:<id>' between one person and the office.
CREATE TABLE chat (id bigserial PRIMARY KEY, room text NOT NULL CHECK (room ~ '^(order:[0-9]+|help:(customer|partner|rider):[0-9]+)$'), kind text NOT NULL CHECK (kind IN ('customer','partner','rider','staff')), person_id bigint NOT NULL, text text NOT NULL CHECK (length(text) BETWEEN 1 AND 500), seen boolean NOT NULL DEFAULT false, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX chat_room ON chat (room, id DESC);
CREATE INDEX chat_waiting ON chat (at) WHERE room LIKE 'help:%' AND kind <> 'staff' AND NOT seen;

-- Bring a friend: who brought whom, and whether that was already rewarded.
ALTER TABLE users ADD COLUMN invite_code text UNIQUE, ADD COLUMN invited_by bigint REFERENCES users(id), ADD COLUMN invite_paid boolean NOT NULL DEFAULT false;
CREATE INDEX users_invited ON users (invited_by) WHERE invited_by IS NOT NULL;

-- A kitchen with too much to do says so, and everybody sees the longer time.
ALTER TABLE restaurants ADD COLUMN rush_minutes int NOT NULL DEFAULT 0 CHECK (rush_minutes BETWEEN 0 AND 60), ADD COLUMN rush_until timestamptz;
CREATE FUNCTION rush(r restaurants) RETURNS int LANGUAGE sql STABLE AS $$ SELECT CASE WHEN r.rush_until > now() THEN r.rush_minutes ELSE 0 END $$;

-- Each goal of a day is paid once.
CREATE TABLE goals_paid (rider_id bigint NOT NULL REFERENCES riders(id), day date NOT NULL, orders int NOT NULL, bonus int NOT NULL, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (rider_id, day, orders));
