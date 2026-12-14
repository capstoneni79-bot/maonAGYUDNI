BEGIN;

-- ============================================================================
-- 012_system_settings_app_columns.sql
-- 001 created system_settings(setting_key, setting_value), but the app reads
-- and writes system_settings(key, value). Without these columns every saved
-- setting (landing page, sidebar theme, master config, module data such as
-- certificate templates, registry form schema) fails to load or save.
-- Adds the app's columns, copies existing values, and keeps both in sync.
-- The server applies the same repair at startup (src/db/index.ts).
-- ============================================================================

ALTER TABLE public.system_settings ADD COLUMN IF NOT EXISTS key TEXT;
ALTER TABLE public.system_settings ADD COLUMN IF NOT EXISTS value JSONB;

UPDATE public.system_settings
  SET key = COALESCE(key, setting_key),
      value = COALESCE(value, setting_value)
  WHERE key IS NULL OR value IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS system_settings_key_uidx
  ON public.system_settings (key);

CREATE OR REPLACE FUNCTION public.system_settings_sync_legacy_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.key := COALESCE(NEW.key, NEW.setting_key);
  NEW.setting_key := COALESCE(NEW.key, NEW.setting_key);
  NEW.value := COALESCE(NEW.value, NEW.setting_value);
  NEW.setting_value := COALESCE(NEW.value, NEW.setting_value, '{}'::jsonb);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_system_settings_sync_legacy ON public.system_settings;
CREATE TRIGGER trg_system_settings_sync_legacy
  BEFORE INSERT OR UPDATE ON public.system_settings
  FOR EACH ROW EXECUTE FUNCTION public.system_settings_sync_legacy_columns();

COMMIT;
