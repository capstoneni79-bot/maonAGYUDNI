/**
 * Shared, dependency-free helpers for importing swine records from JSON.
 *
 * Used by the browser import wizard (parsing, flattening, preview) and by the
 * Express import endpoint (re-sanitizing keys/values and registering new
 * dynamic registry fields), so both sides agree on how a JSON key becomes a
 * registry field key.
 */

export const MAX_JSON_IMPORT_BYTES = 15 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 10_000;
export const MAX_IMPORT_COLUMNS = 150;
export const MAX_NEW_FIELDS_PER_IMPORT = 100;
export const MAX_FIELD_KEY_LENGTH = 60;
export const MAX_FIELD_LABEL_LENGTH = 120;
export const MAX_IMPORT_VALUE_LENGTH = 2_000;
export const MAX_FIELD_OPTIONS = 50;
export const MAX_FIELD_OPTION_LENGTH = 100;
const MAX_FLATTEN_DEPTH = 3;

/** Keys that must never be copied from untrusted JSON into an object. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Property names that container objects commonly use for the record list. */
const RECORD_ARRAY_PROPERTIES = ['records', 'data', 'swine', 'swineRecords', 'swine_records', 'items', 'rows'];

/**
 * Every SwineRecord property (camelCase and snake_case spellings). These are
 * part of the fixed record shape, so they are never registered as dynamic
 * registry fields, even when they end up in the custom_fields JSONB.
 */
export const SWINE_RECORD_SYSTEM_KEYS = new Set<string>([
  'id', 'farmerId', 'farmer_id', 'pigIdTag', 'pig_id_tag', 'earTagNo', 'ear_tag_no', 'farmerName', 'farmer_name',
  'ownerName', 'owner_name', 'farmerContact', 'farmer_contact', 'farmerAddress', 'farmer_address', 'barangay',
  'barangay_id', 'barangayId', 'rsbsaId', 'rsbsa_id', 'farmType', 'farm_type', 'farmScale', 'farm_scale', 'asfZone',
  'asf_zone', 'swineType', 'swine_type', 'breed', 'ageWeeks', 'age_weeks', 'weightKg', 'weight_kg', 'actualWeightKg',
  'actual_weight_kg', 'estimatedWeightKg', 'estimated_weight_kg', 'gender', 'sex', 'photoUrl', 'photo_url',
  'latitude', 'longitude', 'distanceToWaterSourceMeters', 'distanceToTourismSchoolMeters', 'distanceToBuiltUpMeters',
  'setbackCompliant', 'birthDate', 'birth_date', 'dateOfBirth', 'date_of_birth', 'dob', 'registry_id', 'age',
  'ageDays', 'age_days', 'ageMonths', 'age_months', 'heartGirthCm', 'bodyLengthCm', 'calculationMethod',
  'biosecurityWarningAcknowledged', 'biosecurityWarning', 'biosecurity_warning', 'status', 'asfStatus',
  'biosecurityScore', 'biosecurityStatus', 'asfDetectionDate', 'readyToSell', 'ready_to_sell', 'targetSellDate',
  'estimatedPricePhp', 'priceEstimate', 'price_estimate', 'isArchived', 'is_archived', 'biosecurity', 'notes',
  'applicableOrdinanceNumber', 'farmName', 'farm_name', 'penCapacity', 'pen_capacity', 'email',
  'residentialAddress', 'sitio', 'createdAt', 'created_at', 'computedPigId', 'computed_pig_id', 'healthStatus',
  'customFields', 'custom_fields', 'registeredBy', 'registered_by', 'registeredAt', 'registered_at', 'updatedAt',
  'updated_at', 'isSynced',
]);

/**
 * Columns that the app computes or manages itself. When a JSON file contains
 * them (for example a re-imported export) they are skipped instead of being
 * turned into new custom columns. Compared after normalizeImportHeader().
 */
export const DERIVED_IMPORT_HEADERS = new Set<string>([
  'age', 'age days', 'age months', 'age weeks', 'estimated weight kg', 'is synced', 'registered at', 'registered by',
  'created at', 'updated at', 'barangay id', 'computed pig id', 'is archived', 'biosecurity warning',
  'biosecurity warning acknowledged', 'farmer id', 'registry id', 'setback compliant',
  'distance to water source meters', 'distance to tourism school meters', 'distance to built up meters',
  'calculation method', 'farmer address',
]);

/** SQL / JS keywords that are prefixed so a field key is never a bare keyword. */
const RESERVED_FIELD_KEYS = new Set([
  'select', 'table', 'from', 'where', 'insert', 'update', 'delete', 'drop', 'alter', 'create', 'order', 'group',
  'by', 'limit', 'offset', 'join', 'inner', 'left', 'right', 'outer', 'on', 'as', 'distinct', 'union', 'case',
  'when', 'then', 'else', 'end', 'null', 'not', 'and', 'or', 'user', 'users', 'status', 'type', 'id', 'primary',
  'key', 'default', 'index', 'values', 'into', 'set', 'view', 'database', 'schema',
]);

export type ImportScalar = string | number | boolean;

export interface JsonImportStats {
  totalRecords: number;
  skippedNonObjects: number;
  flattenedObjects: number;
  joinedArrays: number;
  truncatedValues: number;
  droppedKeys: number;
}

export interface ParsedJsonImport {
  rows: Record<string, ImportScalar>[];
  headers: string[];
  stats: JsonImportStats;
}

function stripControlChars(value: string, keepNewlines: boolean): string {
  // eslint-disable-next-line no-control-regex
  return keepNewlines ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') : value.replace(/[\u0000-\u001F\u007F]/g, ' ');
}

/** Cleans an untrusted JSON key into a display-safe header. Returns '' when the key must be dropped. */
export function sanitizeImportKey(rawKey: string): string {
  const key = stripControlChars(String(rawKey ?? ''), false).replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD_LABEL_LENGTH);
  if (!key || FORBIDDEN_KEYS.has(key)) return '';
  return key;
}

/** Normalizes a header for comparison: splits camelCase, dots, dashes and underscores into lower-case words. */
export function normalizeImportHeader(header: string): string {
  if (!header) return '';
  return header
    .toString()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converts any header into a safe registry field key: lower snake_case,
 * [a-z0-9_] only, never starting with a digit, never a bare reserved word,
 * at most MAX_FIELD_KEY_LENGTH characters. Deterministic, so the browser and
 * the server derive the same key from the same header.
 */
export function toSafeFieldKey(rawHeader: string): string {
  let key = normalizeImportHeader(rawHeader)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .trim()
    .replace(/\s+/g, '_');

  if (!key) key = 'custom_field';
  if (/^\d/.test(key)) key = `fld_${key}`;
  if (RESERVED_FIELD_KEYS.has(key)) key = `custom_${key}`;
  return key.slice(0, MAX_FIELD_KEY_LENGTH).replace(/_+$/g, '') || 'custom_field';
}

/** Readable label from a JSON key: "vaccineStatus" / "feed.brand" -> "Vaccine Status" / "Feed Brand". */
export function labelFromImportKey(rawKey: string): string {
  const words = normalizeImportHeader(sanitizeImportKey(rawKey));
  const label = words.replace(/\b\w/g, c => c.toUpperCase());
  return (label || 'Custom Field').slice(0, MAX_FIELD_LABEL_LENGTH);
}

function truncate(value: string, stats?: JsonImportStats): string {
  if (value.length <= MAX_IMPORT_VALUE_LENGTH) return value;
  if (stats) stats.truncatedValues++;
  return value.slice(0, MAX_IMPORT_VALUE_LENGTH);
}

/**
 * Converts one untrusted JSON value into a scalar that is safe to store and
 * display: trimmed, control characters removed, length-limited. Non-finite
 * numbers and null/undefined become ''. Objects become compact JSON text.
 */
export function sanitizeImportValue(value: unknown, stats?: JsonImportStats): ImportScalar {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'bigint') return truncate(value.toString(), stats);
  if (typeof value === 'string') return truncate(stripControlChars(value, true).trim(), stats);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  if (typeof value === 'object') {
    try {
      return truncate(JSON.stringify(value), stats);
    } catch {
      return '';
    }
  }
  return '';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * Flattens one JSON record into a single level of scalar columns.
 *  - customFields / custom_fields are merged into the top level (their keys win only when not already present)
 *  - nested objects become "parent.child" columns (up to 3 levels, deeper levels are stored as JSON text)
 *  - arrays of scalars become "a, b, c"; arrays containing objects become JSON text
 */
export function flattenJsonRecord(record: Record<string, unknown>, stats?: JsonImportStats): Record<string, ImportScalar> {
  const out: Record<string, ImportScalar> = Object.create(null);

  const assign = (key: string, value: ImportScalar) => {
    if (!(key in out)) out[key] = value;
  };

  const walk = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [rawKey, value] of Object.entries(obj)) {
      const key = sanitizeImportKey(rawKey);
      if (!key) {
        if (stats) stats.droppedKeys++;
        continue;
      }
      const path = prefix ? `${prefix}.${key}` : key;

      if (!prefix && (key === 'customFields' || key === 'custom_fields') && isPlainObject(value)) {
        continue; // merged below, after the top-level fields
      }

      if (Array.isArray(value)) {
        const allScalar = value.every(item => item === null || ['string', 'number', 'boolean'].includes(typeof item));
        if (stats) stats.joinedArrays++;
        assign(
          path,
          allScalar
            ? truncate(value.filter(item => item !== null && item !== '').map(item => sanitizeImportValue(item)).join(', '), stats)
            : sanitizeImportValue(value, stats)
        );
      } else if (isPlainObject(value)) {
        if (depth >= MAX_FLATTEN_DEPTH) {
          assign(path, sanitizeImportValue(value, stats));
        } else {
          if (stats) stats.flattenedObjects++;
          walk(value, path, depth + 1);
        }
      } else {
        assign(path, sanitizeImportValue(value, stats));
      }
    }
  };

  walk(record, '', 1);

  for (const customKey of ['customFields', 'custom_fields']) {
    const custom = record[customKey];
    if (isPlainObject(custom)) walk(custom, '', 2);
  }

  return { ...out };
}

/** Finds the list of records inside a parsed JSON document. */
export function extractJsonRecordArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed)) {
    for (const prop of RECORD_ARRAY_PROPERTIES) {
      if (Array.isArray(parsed[prop])) return parsed[prop] as unknown[];
    }
    // A single record object is accepted as a one-row import.
    if (Object.values(parsed).some(v => !Array.isArray(v))) return [parsed];
  }
  throw new Error(
    `JSON must be an array of swine records, or an object with a ${RECORD_ARRAY_PROPERTIES.slice(0, 3).join(' / ')} array.`
  );
}

/**
 * Parses the text of a .json import file into flat rows and the union of
 * their column headers. Enforces size, row and column limits.
 */
export function parseJsonImport(text: string): ParsedJsonImport {
  if (text.length > MAX_JSON_IMPORT_BYTES) {
    throw new Error(`JSON file is too large. The limit is ${Math.round(MAX_JSON_IMPORT_BYTES / 1024 / 1024)} MB.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err: any) {
    throw new Error(`The file is not valid JSON (${err?.message || 'parse error'}).`);
  }

  const items = extractJsonRecordArray(parsed);
  if (items.length > MAX_IMPORT_ROWS) {
    throw new Error(`JSON contains ${items.length.toLocaleString()} records. Import at most ${MAX_IMPORT_ROWS.toLocaleString()} at a time.`);
  }

  const stats: JsonImportStats = {
    totalRecords: items.length,
    skippedNonObjects: 0,
    flattenedObjects: 0,
    joinedArrays: 0,
    truncatedValues: 0,
    droppedKeys: 0,
  };

  const rows: Record<string, ImportScalar>[] = [];
  for (const item of items) {
    if (!isPlainObject(item)) {
      stats.skippedNonObjects++;
      continue;
    }
    const flat = flattenJsonRecord(item, stats);
    if (Object.keys(flat).length > 0) rows.push(flat);
  }

  if (rows.length === 0) {
    throw new Error('JSON does not contain any swine record objects.');
  }

  const headerSet = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) headerSet.add(key);
  const headers = Array.from(headerSet);
  if (headers.length > MAX_IMPORT_COLUMNS) {
    throw new Error(`JSON has ${headers.length} different fields. The limit is ${MAX_IMPORT_COLUMNS} per import.`);
  }

  return { rows, headers, stats };
}

const ALLOWED_IMPORT_FIELD_TYPES = new Set([
  'text', 'textarea', 'number', 'date', 'dropdown', 'yes_no', 'checkbox', 'phone', 'email',
]);

export interface ImportedFieldDefinition {
  fieldKey: string;
  label: string;
  type: string;
  options?: string[];
  labelCeb?: string;
  labelFil?: string;
}

/**
 * Validates a field definition sent by the browser before it is written to
 * registry_schema. Unknown types fall back to 'text'; labels and options are
 * cleaned and length-limited. Returns null when the definition is unusable.
 */
export function sanitizeImportedFieldDefinition(input: unknown): ImportedFieldDefinition | null {
  if (!isPlainObject(input)) return null;
  const rawKey = typeof input.fieldKey === 'string' ? input.fieldKey : typeof input.label === 'string' ? input.label : '';
  if (!rawKey.trim()) return null;
  const fieldKey = toSafeFieldKey(rawKey);
  const label = typeof input.label === 'string' && sanitizeImportKey(input.label) ? sanitizeImportKey(input.label) : labelFromImportKey(rawKey);
  const type = typeof input.type === 'string' && ALLOWED_IMPORT_FIELD_TYPES.has(input.type) ? input.type : 'text';
  const options = Array.isArray(input.options)
    ? Array.from(
        new Set(
          input.options
            .filter(o => ['string', 'number'].includes(typeof o))
            .map(o => stripControlChars(String(o), false).trim().slice(0, MAX_FIELD_OPTION_LENGTH))
            .filter(Boolean)
        )
      ).slice(0, MAX_FIELD_OPTIONS)
    : undefined;
  const translated = (value: unknown) => (typeof value === 'string' && sanitizeImportKey(value) ? sanitizeImportKey(value) : undefined);
  const labelCeb = translated(input.labelCeb);
  const labelFil = translated(input.labelFil);
  return {
    fieldKey,
    label,
    type: type === 'dropdown' && !options?.length ? 'text' : type,
    ...(options?.length ? { options } : {}),
    ...(labelCeb ? { labelCeb } : {}),
    ...(labelFil ? { labelFil } : {}),
  };
}

/** Infers a registry field type from stored values (used when the browser sent no definition). */
export function inferFieldTypeFromValues(values: unknown[]): string {
  const present = values.filter(v => v !== '' && v !== null && v !== undefined);
  if (present.length === 0) return 'text';
  if (present.every(v => typeof v === 'boolean')) return 'yes_no';
  if (present.every(v => typeof v === 'number')) return 'number';
  if (present.every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)))) return 'date';
  if (present.some(v => typeof v === 'string' && v.length > 80)) return 'textarea';
  return 'text';
}

/**
 * customFields keys that the app itself writes (biosecurity checklist, legacy
 * camelCase keys). They are read by name in registryFieldUtils.getFieldValue,
 * so they are never renamed or registered as new columns.
 */
export const APP_CUSTOM_FIELD_KEYS = new Set<string>([
  'governingOrdinance', 'farmerBirthDate', 'farmer_birth_date', 'farmClassification', 'farm_classification',
  'asfClearanceStatus', 'health_notes', 'purok',
]);

/** True when a customFields key may become a dynamic registry column. */
export function isRegistrableCustomKey(key: string): boolean {
  return (
    Boolean(sanitizeImportKey(key)) &&
    !SWINE_RECORD_SYSTEM_KEYS.has(key) &&
    !APP_CUSTOM_FIELD_KEYS.has(key) &&
    !/^fld_/i.test(key)
  );
}

/** Same camelCase variant that getFieldValue() tries when reading a custom value. */
export function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z])/g, (_, g: string) => g.toUpperCase());
}

const MAX_CUSTOM_KEYS_PER_RECORD = MAX_IMPORT_COLUMNS * 2;
const MAX_ARRAY_ITEMS = 100;

function sanitizeStoredCustomValue(value: unknown): unknown {
  if (Array.isArray(value) && value.every(item => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
    return value.slice(0, MAX_ARRAY_ITEMS).map(item => sanitizeImportValue(item));
  }
  return sanitizeImportValue(value);
}

export interface ImportFieldCandidate {
  fieldKey: string;
  values: unknown[];
}

export interface PreparedImportRecords {
  records: Record<string, any>[];
  /** Registrable custom keys found in the records, by safe field key. */
  candidates: Map<string, ImportFieldCandidate>;
}

/**
 * Server-side normalization of incoming import records before they are saved:
 *  - unknown top-level keys are moved into customFields (that is where they are stored anyway)
 *  - every custom key/value is sanitized and length-limited; forbidden keys are dropped
 *  - a custom key is renamed to its safe field key unless the registry can already read it
 *    (exact safe key, or its camelCase variant), so the registered column always finds its value
 */
export function prepareImportedRecordsForStorage(records: unknown[]): PreparedImportRecords {
  const candidates = new Map<string, ImportFieldCandidate>();
  const prepared: Record<string, any>[] = [];

  for (const input of records) {
    if (!isPlainObject(input)) throw new Error('Import records must be JSON objects.');

    const base: Record<string, any> = {};
    const rawCustom: [string, unknown][] = [];
    for (const [key, value] of Object.entries(input)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (key === 'customFields' || key === 'custom_fields') {
        if (isPlainObject(value)) rawCustom.push(...Object.entries(value));
        continue;
      }
      if (SWINE_RECORD_SYSTEM_KEYS.has(key) || value === undefined || typeof value === 'function') {
        base[key] = value;
      } else {
        rawCustom.push([key, value]);
      }
    }

    if (rawCustom.length > MAX_CUSTOM_KEYS_PER_RECORD) {
      throw new Error(`A record has ${rawCustom.length} custom fields. The limit is ${MAX_CUSTOM_KEYS_PER_RECORD}.`);
    }

    const customFields: Record<string, unknown> = {};
    for (const [rawKey, rawValue] of rawCustom) {
      if (FORBIDDEN_KEYS.has(rawKey) || rawValue === undefined) continue;
      const value = sanitizeStoredCustomValue(rawValue);

      if (!isRegistrableCustomKey(rawKey)) {
        if (sanitizeImportKey(rawKey) === rawKey && !(rawKey in customFields)) customFields[rawKey] = value;
        continue;
      }

      const safeKey = toSafeFieldKey(rawKey);
      const storageKey = rawKey === safeKey || snakeToCamelKey(safeKey) === rawKey ? rawKey : safeKey;
      if (storageKey in customFields) continue;
      customFields[storageKey] = value;

      const candidate = candidates.get(safeKey) || { fieldKey: safeKey, values: [] };
      if (candidate.values.length < 30 && value !== '') candidate.values.push(value);
      candidates.set(safeKey, candidate);
    }

    prepared.push({ ...base, customFields });
  }

  return { records: prepared, candidates };
}
