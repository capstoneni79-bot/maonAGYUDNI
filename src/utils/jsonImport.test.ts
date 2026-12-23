import test from 'node:test';
import assert from 'node:assert/strict';
import {
  flattenJsonRecord,
  labelFromImportKey,
  MAX_IMPORT_VALUE_LENGTH,
  parseJsonImport,
  prepareImportedRecordsForStorage,
  sanitizeImportedFieldDefinition,
  toSafeFieldKey,
} from './jsonImport';
import { analyzeImportColumns, validateImportRow } from './columnMatcher';
import { INITIAL_REGISTRY_FORM_SCHEMA } from '../data/initialFormSchema';
import type { Barangay } from '../types';

const barangays = [{ name: 'Calinao' }, { name: 'Poblacion' }] as Barangay[];

function importJson(records: unknown, options = {}) {
  const parsed = parseJsonImport(JSON.stringify(records));
  const mappings = analyzeImportColumns(parsed.headers, parsed.rows, INITIAL_REGISTRY_FORM_SCHEMA);
  const seen = new Set<string>();
  const results = parsed.rows.map((row, i) =>
    validateImportRow(i + 1, row, mappings, barangays, new Set(), seen, 'update', options)
  );
  return { parsed, mappings, results };
}

test('camelCase JSON keys map to core fields instead of failing as missing', () => {
  const { mappings, results } = importJson([
    { pigIdTag: 'HIN-2026-0001', farmerName: 'Juan Dela Cruz', barangay: 'Calinao', birthDate: '2026-05-01', weightKg: 55 },
  ]);
  const byHeader = Object.fromEntries(mappings.map(m => [m.fileHeader, m]));
  assert.equal(byHeader.pigIdTag.targetFieldKey, 'pig_id_tag');
  assert.equal(byHeader.farmerName.targetFieldKey, 'farmer_name');
  assert.equal(byHeader.weightKg.targetFieldKey, 'actual_weight_kg');
  assert.equal(results[0].isValid, true);
  assert.equal(results[0].mappedRecord.farmerName, 'Juan Dela Cruz');
  assert.equal(results[0].mappedRecord.weightKg, 55);
  assert.deepEqual(results[0].mappedRecord.customFields, {});
});

test('unknown keys become new typed columns; nested objects and arrays are flattened', () => {
  const { mappings, results } = importJson([
    { farmer_name: 'A', barangay: 'Calinao', vaccineStatus: 'Complete', feed: { brand: 'B-Meg', kgPerDay: 2 }, tags: ['x', 'y'], dewormed: true },
    { farmer_name: 'B', barangay: 'Calinao', vaccineStatus: 'Partial', feed: { brand: 'Pigrolac', kgPerDay: 2.5 }, dewormed: false },
  ]);
  const newCols = Object.fromEntries(mappings.filter(m => m.isNewField).map(m => [m.fileHeader, m]));
  assert.equal(newCols.vaccineStatus.targetFieldKey, 'vaccine_status');
  assert.equal(newCols['feed.brand'].targetFieldKey, 'feed_brand');
  assert.equal(newCols['feed.kgPerDay'].targetFieldKey, 'feed_kg_per_day');
  assert.equal(newCols['feed.kgPerDay'].detectedDataType, 'number');
  assert.equal(newCols.dewormed.detectedDataType, 'yes_no');
  assert.equal(newCols.vaccineStatus.labelEn, 'Vaccine Status');
  assert.deepEqual(results[0].mappedRecord.customFields, {
    vaccine_status: 'Complete',
    feed_brand: 'B-Meg',
    feed_kg_per_day: 2,
    tags: 'x, y',
    dewormed: true,
  });
  assert.equal(results[1].mappedRecord.customFields?.dewormed, false);
  assert.equal(results[1].mappedRecord.customFields?.tags, undefined);
});

test('rows missing farmer name or barangay are filled with defaults and flagged, not rejected', () => {
  const { results } = importJson([{ pigIdTag: 'HIN-2026-0009', weight: 40 }]);
  assert.equal(results[0].isValid, true);
  assert.equal(results[0].mappedRecord.farmerName, 'Unspecified Farmer');
  assert.equal(results[0].mappedRecord.barangay, 'Poblacion');
  assert.deepEqual(results[0].warnings.map(w => w.field).sort(), ['barangay', 'farmer_name']);

  const focal = importJson([{ farmerName: 'C' }], { defaultBarangay: 'Calinao' });
  assert.equal(focal.results[0].mappedRecord.barangay, 'Calinao');
});

test('registry fields missing from the file get their configured default value', () => {
  const { results } = importJson([{ farmerName: 'D', barangay: 'Calinao' }], { fieldDefaults: { feed_type: 'Commercial' } });
  assert.equal(results[0].mappedRecord.customFields?.feed_type, 'Commercial');
});

test('re-imported app exports skip calculated columns and duplicate id columns', () => {
  const { mappings, results } = importJson({
    swine: [
      {
        id: '6f1c2b8e-2a4b-4c4d-9e8f-0a1b2c3d4e5f',
        pigIdTag: 'HIN-2026-0100',
        earTagNo: 'HIN-2026-0100',
        farmerName: 'E',
        barangay: 'Calinao',
        ageDays: 40,
        isSynced: true,
        registeredAt: '2026-01-01T00:00:00Z',
        customFields: { vaccineStatus: 'Complete' },
      },
    ],
  });
  const status = Object.fromEntries(mappings.map(m => [m.fileHeader, m.matchStatus]));
  assert.equal(status.id, 'ignored');
  assert.equal(status.earTagNo, 'ignored');
  assert.equal(status.ageDays, 'ignored');
  assert.equal(status.isSynced, 'ignored');
  assert.equal(status.pigIdTag, 'matched_core');
  assert.equal(results[0].mappedRecord.pigIdTag, 'HIN-2026-0100');
  assert.deepEqual(results[0].mappedRecord.customFields, { vaccine_status: 'Complete' });
});

test('keys and values are sanitized and limited', () => {
  const flat = flattenJsonRecord(JSON.parse('{"__proto__": {"x": 1}, "a\\u0000b": "v", "long": "' + 'z'.repeat(MAX_IMPORT_VALUE_LENGTH + 50) + '"}'));
  assert.equal(Object.prototype.hasOwnProperty.call(flat, '__proto__'), false);
  assert.equal(flat['a b'], 'v');
  assert.equal(String(flat.long).length, MAX_IMPORT_VALUE_LENGTH);

  assert.equal(toSafeFieldKey("name'); DROP TABLE swine_records;--"), 'name_drop_table_swine_records');
  assert.equal(toSafeFieldKey('2nd Dose'), 'fld_2nd_dose');
  assert.equal(toSafeFieldKey('Select'), 'custom_select');
  assert.equal(toSafeFieldKey('x'.repeat(200)).length, 60);
  assert.equal(labelFromImportKey('feed.kgPerDay'), 'Feed Kg Per Day');

  assert.throws(() => parseJsonImport('{not json'), /not valid JSON/);
  assert.throws(() => parseJsonImport('[1, 2]'), /does not contain any swine record/);
  assert.throws(() => parseJsonImport('"text"'), /must be an array/);
});

test('field definitions from the browser are validated before reaching the database', () => {
  assert.deepEqual(
    sanitizeImportedFieldDefinition({ fieldKey: 'Vaccine Status!', label: 'Vaccine\u0007 Status', type: 'dropdown', options: ['A', 'A', 5, { x: 1 }] }),
    { fieldKey: 'vaccine_status', label: 'Vaccine Status', type: 'dropdown', options: ['A', '5'] }
  );
  assert.equal(sanitizeImportedFieldDefinition({ fieldKey: 'x', type: 'raw_sql' })?.type, 'text');
  assert.equal(sanitizeImportedFieldDefinition({ fieldKey: 'x', type: 'dropdown' })?.type, 'text');
  assert.equal(sanitizeImportedFieldDefinition('nope'), null);
});

test('server prepares records: unknown keys move to customFields under readable keys', () => {
  const { records, candidates } = prepareImportedRecordsForStorage([
    {
      pigIdTag: 'HIN-2026-0001',
      ageWeeks: 4,
      litterSize: 9,
      'Feed Brand!': 'B-Meg',
      customFields: { vaccineStatus: 'Complete', fld_sitio: 'Purok 1', asfClearanceStatus: 'Cleared' },
    },
  ]);
  assert.equal(records[0].ageWeeks, 4);
  assert.deepEqual(records[0].customFields, {
    litterSize: 9,
    feed_brand: 'B-Meg',
    vaccineStatus: 'Complete',
    fld_sitio: 'Purok 1',
    asfClearanceStatus: 'Cleared',
  });
  assert.deepEqual(Array.from(candidates.keys()).sort(), ['feed_brand', 'litter_size', 'vaccine_status']);
  assert.throws(() => prepareImportedRecordsForStorage([[1]]), /must be JSON objects/);
});
