-- Messages: what they are about, where a tap leads, and who wants which.
ALTER TABLE notices ADD COLUMN topic text NOT NULL DEFAULT 'news' CHECK (topic IN ('order','wallet','help','offer','reminder','news')), ADD COLUMN go text NOT NULL DEFAULT 'none' CHECK (go IN ('none','restaurant','cuisine','search','cart','rate','invite','home')), ADD COLUMN value text NOT NULL DEFAULT '' CHECK (length(value) <= 60), ADD COLUMN image text NOT NULL DEFAULT '';
UPDATE notices SET topic = CASE WHEN title LIKE '%wallet%' THEN 'wallet' ELSE 'order' END WHERE order_id IS NOT NULL OR title LIKE '%wallet%';
ALTER TABLE users ADD COLUMN wants_offers boolean NOT NULL DEFAULT true, ADD COLUMN wants_reminders boolean NOT NULL DEFAULT true;

-- A message the office writes now for later, or for some customers only.
CREATE TABLE campaigns (id bigserial PRIMARY KEY, title text NOT NULL, text text NOT NULL DEFAULT '', topic text NOT NULL CHECK (topic IN ('offer','news')), who text NOT NULL CHECK (who IN ('all','new','sleeping','loyal')), go text NOT NULL DEFAULT 'none', value text NOT NULL DEFAULT '', image text NOT NULL DEFAULT '', send_at timestamptz NOT NULL, sent_at timestamptz, reached int NOT NULL DEFAULT 0, stopped boolean NOT NULL DEFAULT false, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX campaigns_due ON campaigns (send_at) WHERE sent_at IS NULL AND NOT stopped;

-- Reminders that write themselves: each reason only once.
CREATE TABLE nudges (user_id bigint NOT NULL REFERENCES users(id), kind text NOT NULL, ref bigint NOT NULL DEFAULT 0, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, kind, ref));
CREATE INDEX nudges_when ON nudges (user_id, at DESC);
CREATE INDEX sections_text ON sections USING gin (name gin_trgm_ops);
