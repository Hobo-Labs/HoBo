import type { Migration } from "./index.js";

export const TENANT_KEY_MIGRATIONS: readonly Migration[] = Object.freeze([
	Object.freeze({
		version: 1,
		name: "tenant_keys",
		sql: (s: string) => `
CREATE TABLE ${s}.keys (
  tenant text NOT NULL CHECK (tenant <> ''),
  subject text NOT NULL,
  key_id text NOT NULL UNIQUE,
  wrapped text NOT NULL CHECK (wrapped <> ''),
  minted_at text NOT NULL,
  PRIMARY KEY (tenant, subject)
);
CREATE TABLE ${s}.tombstones (
  tenant text NOT NULL CHECK (tenant <> ''),
  subject text NOT NULL,
  statement text NOT NULL CHECK (statement <> ''),
  shredded_at text NOT NULL,
  PRIMARY KEY (tenant, subject)
);
CREATE TABLE ${s}.closures (
  tenant text PRIMARY KEY CHECK (tenant <> ''),
  closed_at text NOT NULL
);
CREATE FUNCTION ${s}.keep_row() RETURNS trigger LANGUAGE plpgsql AS $keep$
BEGIN
  RAISE EXCEPTION '% rows are permanent', TG_TABLE_NAME USING ERRCODE = 'P0001';
END
$keep$;
CREATE TRIGGER tombstones_are_permanent
  BEFORE UPDATE OR DELETE ON ${s}.tombstones
  FOR EACH ROW EXECUTE FUNCTION ${s}.keep_row();
CREATE TRIGGER closures_are_permanent
  BEFORE UPDATE OR DELETE ON ${s}.closures
  FOR EACH ROW EXECUTE FUNCTION ${s}.keep_row();
CREATE TRIGGER tombstones_are_not_truncated
  BEFORE TRUNCATE ON ${s}.tombstones
  FOR EACH STATEMENT EXECUTE FUNCTION ${s}.keep_row();
CREATE TRIGGER closures_are_not_truncated
  BEFORE TRUNCATE ON ${s}.closures
  FOR EACH STATEMENT EXECUTE FUNCTION ${s}.keep_row();
CREATE FUNCTION ${s}.refuse_shredded_key() RETURNS trigger
LANGUAGE plpgsql AS $shredded$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ${s}.tombstones t
    WHERE t.tenant = NEW.tenant AND t.subject IN ('', NEW.subject)
  ) THEN
    RAISE EXCEPTION 'a shredded key cannot return' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END
$shredded$;
CREATE TRIGGER keys_stay_shredded
  BEFORE INSERT OR UPDATE ON ${s}.keys
  FOR EACH ROW EXECUTE FUNCTION ${s}.refuse_shredded_key();
`,
	}),
]);
