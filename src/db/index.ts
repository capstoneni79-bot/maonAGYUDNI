import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, PoolConfig } from 'pg';
import * as schema from './schema.ts';
import { INITIAL_REGISTRY_FORM_SCHEMA } from '../data/initialFormSchema.ts';
import { toFieldKey } from '../utils/registryFieldUtils.ts';

declare global {
  var _postgresPool: any | undefined;
  var _isPgMem: boolean | undefined;
}

/**
 * Reads the PostgreSQL connection string. DATABASE_URL is preferred;
 * SUPABASE_DATABASE_URL and POSTGRES_URL (set by the Vercel Supabase
 * integration) are accepted so the health check and the pool agree.
 */
export function getConfiguredDatabaseUrl(): string | undefined {
  return (
    process.env.DATABASE_URL?.trim() ||
    process.env.SUPABASE_DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    undefined
  );
}

/**
 * Creates the application's database connection pool.
 *
 * PRODUCTION:
 *   DATABASE_URL is REQUIRED.
 *   Supabase PostgreSQL is used.
 *
 * DEVELOPMENT:
 *   DATABASE_URL is REQUIRED; no embedded database fallback is permitted.
 */
export const createPool = () => {
  // Reuse an existing pool.
  if (global._postgresPool) {
    return global._postgresPool;
  }

  const databaseUrl = getConfiguredDatabaseUrl();

  // =========================================================
  // PRODUCTION
  // =========================================================

  if (process.env.NODE_ENV === 'production') {
    if (!databaseUrl) {
      throw new Error(
        'DATABASE_URL is not configured. Add DATABASE_URL (or POSTGRES_URL) to Vercel Environment Variables.'
      );
    }

    const poolConfig: PoolConfig = {
      connectionString: databaseUrl,

      // Supabase PostgreSQL connection.
      // This allows the Supabase pooler certificate.
      ssl: {
        rejectUnauthorized: false,
      },

      // Vercel serverless should use a very small pool.
      max: 1,

      // Fail instead of hanging indefinitely.
      connectionTimeoutMillis: 15000,

      // Close idle connections after 30 seconds.
      idleTimeoutMillis: 30000,
    };

    global._postgresPool = new Pool(poolConfig);
    global._isPgMem = false;

    global._postgresPool.on('error', (err: any) => {
      console.error(
        'PostgreSQL pool error:',
        err?.message || err
      );
    });

    return global._postgresPool;
  }

  // =========================================================
  // LOCAL DEVELOPMENT WITH DATABASE_URL
  // =========================================================

  if (databaseUrl) {
    const poolConfig: PoolConfig = {
      connectionString: databaseUrl,

      ssl: databaseUrl.includes('supabase')
        ? {
            rejectUnauthorized: false,
          }
        : undefined,

      max: 5,

      connectionTimeoutMillis: 15000,

      idleTimeoutMillis: 30000,
    };

    global._postgresPool = new Pool(poolConfig);
    global._isPgMem = false;

    global._postgresPool.on('error', (err: any) => {
      console.warn(
        'PostgreSQL pool error:',
        err?.message || err
      );
    });

    return global._postgresPool;
  }

  throw new Error('DATABASE_URL is required. Configure the shared PostgreSQL database; local in-memory persistence is disabled.');
};

/**
 * SINGLE application database pool.
 *
 * This is a stable handle that always forwards to the CURRENT pool
 * (global._postgresPool). The pool is created on first use, so a missing
 * DATABASE_URL surfaces as a request error (and in /api/health) instead of
 * crashing the whole server at import time. When the admin switches the
 * connection with updateDatabaseConnection(), every module that imported
 * `pool` or `db` automatically uses the new pool.
 *
 * IMPORTANT:
 * Do not declare pool or createPool again anywhere below.
 */
export const pool: Pool = new Proxy(Object.create(Pool.prototype) as Pool, {
  get(_target, property) {
    // Answer type probes (drizzle's config detection) without opening a pool.
    if (property === 'constructor') return Pool;
    const current = createPool();
    const value = Reflect.get(current, property, current);
    return typeof value === 'function' ? value.bind(current) : value;
  },
  set(_target, property, value) {
    return Reflect.set(createPool(), property, value);
  },
  defineProperty(_target, property, descriptor) {
    return Reflect.defineProperty(createPool(), property, { ...descriptor, configurable: true });
  },
  deleteProperty(_target, property) {
    return Reflect.deleteProperty(createPool(), property);
  },
});

/**
 * Drizzle database instance.
 */
export const db = drizzle(pool, { schema });

/**
 * Dynamically switches the active database connection pool
 * and re-initializes tables.
 */
export async function updateDatabaseConnection(
  connectionString: string
): Promise<{ success: boolean; message: string }> {
  try {
    const cleanedConnectionString = connectionString?.trim();

    if (!cleanedConnectionString) {
      return {
        success: false,
        message: 'Database connection string is empty.',
      };
    }

    const testResult = await testDatabaseConnection(
      cleanedConnectionString
    );

    if (!testResult.success) {
      return {
        success: false,
        message: testResult.message,
      };
    }

    const isRemote =
      cleanedConnectionString.includes('supabase') ||
      cleanedConnectionString.includes('sslmode=require') ||
      process.env.NODE_ENV === 'production';

    const newPool = new Pool({
      connectionString: cleanedConnectionString,

      ssl: isRemote
        ? {
            rejectUnauthorized: false,
          }
        : undefined,

      // Keep the pool small for serverless.
      max: 1,

      connectionTimeoutMillis: 15000,

      idleTimeoutMillis: 30000,
    });

    // Close old PostgreSQL pool.
    if (global._postgresPool && !global._isPgMem) {
      try {
        await global._postgresPool.end();
      } catch {
        // Ignore old pool shutdown errors.
      }
    }

    global._postgresPool = newPool;
    global._isPgMem = false;

    process.env.DATABASE_URL = cleanedConnectionString;

    initPromise = null;
    await initPostgresTables();

    return {
      success: true,
      message:
        'Switched to new PostgreSQL connection successfully!',
    };
  } catch (err: any) {
    return {
      success: false,
      message:
        err?.message ||
        'Failed to switch database pool',
    };
  }
}

/**
 * Test a PostgreSQL connection without replacing
 * the application's current pool.
 */
export async function testDatabaseConnection(
  connectionString: string
): Promise<{
  success: boolean;
  message: string;
  errorCode?: string;
  errorKind?: string;
}> {
  let testPool: Pool | null = null;

  try {
    const cleanedConnectionString =
      connectionString?.trim();

    if (!cleanedConnectionString) {
      return {
        success: false,
        message: 'Database connection string is empty.',
        errorKind: 'configuration',
      };
    }

    const isSupabase =
      cleanedConnectionString.includes('supabase');

    testPool = new Pool({
      connectionString: cleanedConnectionString,

      ssl: isSupabase
        ? {
            rejectUnauthorized: false,
          }
        : undefined,

      max: 1,

      connectionTimeoutMillis: 15000,

      idleTimeoutMillis: 30000,
    });

    const client = await testPool.connect();

    try {
      await client.query('SELECT 1');

      return {
        success: true,
        message:
          'PostgreSQL database connection successful.',
      };
    } finally {
      client.release();
    }
  } catch (err: any) {
    const errorCode = err?.code || undefined;
    const message =
      err?.message ||
      'Unable to connect to PostgreSQL database.';

    let errorKind = 'unknown';

    if (
      errorCode === '28P01' ||
      errorCode === '28000'
    ) {
      errorKind = 'authentication';
    } else if (
      errorCode === 'ENOTFOUND' ||
      errorCode === 'EAI_AGAIN'
    ) {
      errorKind = 'dns';
    } else if (
      errorCode === 'ETIMEDOUT' ||
      errorCode === 'ECONNREFUSED'
    ) {
      errorKind = 'network';
    } else if (
      message.toLowerCase().includes('password')
    ) {
      errorKind = 'authentication';
    } else if (
      message.toLowerCase().includes('timeout')
    ) {
      errorKind = 'timeout';
    }

    return {
      success: false,
      message,
      errorCode,
      errorKind,
    };
  } finally {
    if (testPool) {
      try {
        await testPool.end();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/**
 * No-op retained for backwards compatibility.
 * Local in-memory persistence is disabled; all data uses PostgreSQL.
 */
export async function persistLocalDatabase(): Promise<void> {}

/**
 * Initializes all required PostgreSQL tables
 * on Supabase or local PostgreSQL.
 */
let initPromise: Promise<boolean> | null = null;

/**
 * Runs table initialization once per process. Concurrent callers (server.ts,
 * createApp() and the Vercel entry all call this at startup) share the same
 * run instead of racing each other with CREATE TABLE statements, which caused
 * "duplicate key value violates unique constraint pg_type_typname_nsp_index".
 * A failed run is not cached, so the next call retries.
 */
export function initPostgresTables(): Promise<boolean> {
  if (!initPromise) {
    initPromise = runInitPostgresTables().then(ok => {
      if (!ok) initPromise = null;
      return ok;
    });
  }
  return initPromise;
}

async function runInitPostgresTables(): Promise<boolean> {
  try {
    const client = await pool.connect();

    try {
      await client.query(`
        -- =====================================================
        -- 1. USERS
        -- =====================================================

        CREATE TABLE IF NOT EXISTS users (
          id UUID PRIMARY KEY,
          uid TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL,
          name TEXT,
          role TEXT NOT NULL DEFAULT 'focal',
          assigned_barangay TEXT,
          phone TEXT,
          auth_user_id UUID,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
          status TEXT NOT NULL DEFAULT 'active',
          created_at TIMESTAMP DEFAULT now()
        );

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS uid TEXT;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS email TEXT;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS name TEXT;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'focal';

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS assigned_barangay TEXT;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS phone TEXT;

        ALTER TABLE users DROP COLUMN IF EXISTS password;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS auth_user_id UUID;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '[]'::jsonb;

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';

        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT now();


        -- =====================================================
        -- 2. SWINE RECORDS
        -- =====================================================

        CREATE TABLE IF NOT EXISTS swine_records (
          id TEXT PRIMARY KEY,
          computed_pig_id TEXT NOT NULL,
          pig_id_tag TEXT,
          ear_tag_no TEXT,
          farmer_name TEXT NOT NULL,
          farm_name TEXT,
          farmer_contact TEXT,
          barangay TEXT NOT NULL,
          birth_date TEXT,
          age_days INTEGER,
          age_months TEXT,
          estimated_weight_kg TEXT,
          actual_weight_kg TEXT,
          swine_type TEXT NOT NULL DEFAULT 'FATTER_GROWER',
          farm_scale TEXT NOT NULL DEFAULT 'BACKYARD',
          asf_zone TEXT NOT NULL DEFAULT 'RED',
          biosecurity_warning BOOLEAN NOT NULL DEFAULT FALSE,
          status TEXT NOT NULL DEFAULT 'HEALTHY',
          ready_to_sell BOOLEAN NOT NULL DEFAULT FALSE,
          price_estimate TEXT,
          photo_url TEXT,
          is_archived BOOLEAN NOT NULL DEFAULT FALSE,
          registered_at TEXT NOT NULL,
          custom_fields JSONB,
          created_at TIMESTAMP DEFAULT now()
        );

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS computed_pig_id TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS pig_id_tag TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS ear_tag_no TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS farmer_name TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS farm_name TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS farmer_contact TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS barangay TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS birth_date TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS age_days INTEGER;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS age_months TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS estimated_weight_kg TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS actual_weight_kg TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS swine_type TEXT
          DEFAULT 'FATTER_GROWER';

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS farm_scale TEXT
          DEFAULT 'BACKYARD';

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS asf_zone TEXT
          DEFAULT 'RED';

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS biosecurity_warning BOOLEAN
          DEFAULT FALSE;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS status TEXT
          DEFAULT 'HEALTHY';

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS ready_to_sell BOOLEAN
          DEFAULT FALSE;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS price_estimate TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS photo_url TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS is_archived BOOLEAN
          DEFAULT FALSE;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS registered_at TEXT;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS custom_fields JSONB;

        ALTER TABLE swine_records
          ADD COLUMN IF NOT EXISTS created_at TIMESTAMP
          DEFAULT now();


        -- =====================================================
        -- 3. ISSUED CERTIFICATES
        -- =====================================================

        CREATE TABLE IF NOT EXISTS issued_certificates (
          id TEXT PRIMARY KEY,
          control_number TEXT NOT NULL,
          swine_id TEXT,
          farmer_name TEXT NOT NULL,
          barangay TEXT NOT NULL,
          issue_date TEXT NOT NULL,
          purpose TEXT NOT NULL,
          destination TEXT,
          inspected_by TEXT NOT NULL,
          qr_payload TEXT,
          valid_until TEXT,
          status TEXT NOT NULL DEFAULT 'VALID',
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMP DEFAULT now()
        );

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS control_number TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS swine_id TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS farmer_name TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS barangay TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS issue_date TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS purpose TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS destination TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS inspected_by TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS qr_payload TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS valid_until TEXT;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS status TEXT
          DEFAULT 'VALID';

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

        ALTER TABLE issued_certificates
          ADD COLUMN IF NOT EXISTS created_at TIMESTAMP
          DEFAULT now();


        -- =====================================================
        -- 4. MESSAGES
        -- =====================================================

        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          sender_role TEXT NOT NULL DEFAULT 'focal',
          receiver_id TEXT,
          receiver_role TEXT,
          barangay TEXT,
          text TEXT NOT NULL,
          attachments JSONB,
          is_read BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMP DEFAULT now()
        );


        -- =====================================================
        -- 5. MEDIA FILES
        -- =====================================================

        CREATE TABLE IF NOT EXISTS media_files (
          id TEXT PRIMARY KEY,
          file_name TEXT NOT NULL,
          file_path TEXT,
          file_url TEXT NOT NULL,
          mime_type TEXT,
          file_size INTEGER,
          category TEXT NOT NULL DEFAULT 'OTHER',
          alt_text TEXT,
          uploaded_by TEXT,
          created_at TIMESTAMP DEFAULT now()
        );


        -- =====================================================
        -- 6. SYSTEM SETTINGS
        -- =====================================================

        CREATE TABLE IF NOT EXISTS system_settings (
          key TEXT PRIMARY KEY,
          value JSONB,
          updated_at TIMESTAMP DEFAULT now()
        );

        -- Databases created from supabase/migrations/001 have
        -- system_settings(setting_key, setting_value) instead of the
        -- (key, value) columns the app reads and writes. Add the app's
        -- columns, copy existing values over, and keep both in sync.
        DO $settings_compat$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'system_settings'
              AND column_name = 'setting_key'
          ) THEN
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS key TEXT;
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS value JSONB;
            UPDATE system_settings
              SET key = COALESCE(key, setting_key),
                  value = COALESCE(value, setting_value)
              WHERE key IS NULL OR value IS NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS system_settings_key_uidx
              ON system_settings (key);

            CREATE OR REPLACE FUNCTION system_settings_sync_legacy_columns()
            RETURNS trigger LANGUAGE plpgsql AS $fn$
            BEGIN
              NEW.key := COALESCE(NEW.key, NEW.setting_key);
              NEW.setting_key := COALESCE(NEW.key, NEW.setting_key);
              NEW.value := COALESCE(NEW.value, NEW.setting_value);
              NEW.setting_value := COALESCE(NEW.value, NEW.setting_value, '{}'::jsonb);
              RETURN NEW;
            END;
            $fn$;

            DROP TRIGGER IF EXISTS trg_system_settings_sync_legacy ON system_settings;
            CREATE TRIGGER trg_system_settings_sync_legacy
              BEFORE INSERT OR UPDATE ON system_settings
              FOR EACH ROW EXECUTE FUNCTION system_settings_sync_legacy_columns();
          END IF;
        END
        $settings_compat$;


        -- =====================================================
        -- 7. AUDIT LOGS
        -- =====================================================

        CREATE TABLE IF NOT EXISTS audit_logs (
          id SERIAL PRIMARY KEY,
          action TEXT NOT NULL,
          entity TEXT NOT NULL,
          entity_id TEXT,
          user_id TEXT,
          username TEXT,
          user_role TEXT,
          barangay TEXT,
          details TEXT,
          timestamp TIMESTAMP DEFAULT now()
        );


        -- =====================================================
        -- 8. REGISTRY SCHEMA
        -- =====================================================

        CREATE TABLE IF NOT EXISTS registry_schema (
          id TEXT PRIMARY KEY,
          field_key TEXT NOT NULL,
          label TEXT NOT NULL,
          field_type TEXT NOT NULL DEFAULT 'text',
          required BOOLEAN NOT NULL DEFAULT FALSE,
          visible BOOLEAN NOT NULL DEFAULT TRUE,
          options JSONB,
          field_order INTEGER NOT NULL DEFAULT 0,
          section_id TEXT,
          section_title TEXT,
          help_text TEXT,
          placeholder TEXT,
          default_value TEXT,
          is_fixed BOOLEAN DEFAULT FALSE,
          fixed_value TEXT,
          is_auto_generated BOOLEAN DEFAULT FALSE,
          auto_gen_type TEXT,
          auto_gen_pattern TEXT,
          auto_gen_prefix TEXT,
          created_at TIMESTAMP DEFAULT now(),
          updated_at TIMESTAMP DEFAULT now()
        );


        -- =====================================================
        -- PERFORMANCE INDEXES
        -- =====================================================

        CREATE INDEX IF NOT EXISTS idx_swine_barangay
          ON swine_records(barangay);

        CREATE INDEX IF NOT EXISTS idx_swine_status
          ON swine_records(status);

        CREATE INDEX IF NOT EXISTS idx_swine_ready
          ON swine_records(ready_to_sell);

        CREATE INDEX IF NOT EXISTS idx_certs_barangay
          ON issued_certificates(barangay);

        CREATE INDEX IF NOT EXISTS idx_certs_control
          ON issued_certificates(control_number);

        CREATE INDEX IF NOT EXISTS idx_messages_created
          ON messages(created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_media_category
          ON media_files(category);

        CREATE INDEX IF NOT EXISTS idx_reg_schema_key
          ON registry_schema(field_key);

        CREATE INDEX IF NOT EXISTS idx_reg_schema_order
          ON registry_schema(field_order);
      `);

      // =======================================================
      // INITIALIZE REGISTRY FORM SCHEMA
      // =======================================================

      const schemaCountRes =
        await client.query(
          'SELECT COUNT(*) as count FROM registry_schema'
        );

      const count = parseInt(
        schemaCountRes.rows[0]?.count || '0',
        10
      );

      if (count === 0) {
        let order = 0;

        for (
          const sec of INITIAL_REGISTRY_FORM_SCHEMA.sections
        ) {
          for (const f of sec.fields) {
            order++;

            await client.query(
              `
              INSERT INTO registry_schema (
                id,
                field_key,
                label,
                field_type,
                required,
                visible,
                options,
                field_order,
                section_id,
                section_title,
                help_text,
                placeholder,
                default_value,
                is_fixed,
                fixed_value,
                is_auto_generated,
                auto_gen_type,
                auto_gen_pattern,
                auto_gen_prefix
              )
              VALUES (
                $1, $2, $3, $4, $5, $6, $7,
                $8, $9, $10, $11, $12, $13,
                $14, $15, $16, $17, $18, $19
              )
              ON CONFLICT (id) DO NOTHING
              `,
              [
                f.id,

                f.fieldKey ||
                  toFieldKey(f.label, f.id),

                f.label,

                f.type,

                Boolean(f.required),

                f.visible !== false,

                f.options
                  ? JSON.stringify(f.options)
                  : null,

                order,

                sec.id,

                sec.title,

                f.helpText || null,

                f.placeholder || null,

                f.defaultValue
                  ? String(f.defaultValue)
                  : null,

                Boolean(f.isFixed),

                f.fixedValue || null,

                Boolean(f.isAutoGenerated),

                f.autoGenType || null,

                f.autoGenPattern || null,

                f.autoGenPrefix || null,
              ]
            );
          }
        }

        await client.query(
          `
          INSERT INTO system_settings
            (key, value)
          VALUES ($1, $2)
          ON CONFLICT (key) DO NOTHING
          `,
          [
            'registry_form_schema',
            JSON.stringify(
              INITIAL_REGISTRY_FORM_SCHEMA
            ),
          ]
        );
      }

      console.log(
        '✅ PostgreSQL / Supabase tables verified.'
      );

      return true;
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.warn(
      'PostgreSQL connection notice:',
      err?.message || err
    );

    return false;
  }
}