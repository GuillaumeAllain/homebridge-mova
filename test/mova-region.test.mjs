import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMovaRegion } from '../dist/mova-region.js';

test('Canadian accounts use North America with CA account country', () => {
  assert.deepEqual(resolveMovaRegion({region: ' US ', country: ' ca '}), {
    region: 'us', country: 'CA', language: 'en', domain: 'us.iot.mova-tech.com:13267',
  });
});

test('existing accounts retain Europe and Germany defaults', () => {
  assert.equal(resolveMovaRegion().domain, 'eu.iot.mova-tech.com:13267');
  assert.equal(resolveMovaRegion().country, 'DE');
  assert.equal(resolveMovaRegion({region: 'us'}).country, 'US');
});

test('rejects unsupported regions and malformed account countries', () => {
  assert.throws(() => resolveMovaRegion({region: 'ca'}), /Unsupported/);
  assert.throws(() => resolveMovaRegion({country: 'Canada'}), /two-letter/);
});
