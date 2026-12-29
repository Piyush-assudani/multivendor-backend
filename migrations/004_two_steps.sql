-- The second step of the office login: a code from an authenticator app. used is the last 30 seconds whose code was spent, so a code that was seen works only once.
ALTER TABLE staff ADD COLUMN totp_secret text NOT NULL DEFAULT '', ADD COLUMN totp_used bigint NOT NULL DEFAULT 0;
