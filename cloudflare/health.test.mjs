import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyHealthError, isStagingMongoUri } from './health.js';

test('Mongo health requires the exact pinned staging host and database', () => {
  const uri = 'mongodb+srv://cluster0.example.mongodb.net/smartexit_staging';
  assert.equal(isStagingMongoUri(uri, 'cluster0.example.mongodb.net'), true);
  assert.equal(isStagingMongoUri(uri, 'other.example.mongodb.net'), false);
  assert.equal(isStagingMongoUri(uri, undefined), false);
  assert.equal(isStagingMongoUri('mongodb+srv://cluster0.example.mongodb.net/neondb', 'cluster0.example.mongodb.net'), false);
  assert.equal(isStagingMongoUri('https://cluster0.example.mongodb.net/smartexit_staging', 'cluster0.example.mongodb.net'), false);
});

test('health error diagnostics return sanitized provider categories', () => {
  assert.equal(classifyHealthError({ name: 'MongoServerSelectionError', code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(classifyHealthError({ code: 'ENOTFOUND' }), 'dns');
  assert.equal(classifyHealthError({ name: 'MongoNetworkError', message: 'socket closed' }), 'socket closed');
  assert.equal(classifyHealthError(new Error('opaque failure containing credentials')), 'connection');
});
