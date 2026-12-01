import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const ui = fs.readFileSync(
  'app/admin/ai-control-center.tsx',
  'utf8',
);

test('manual advisory button exists', () => {
  assert.match(ui, /Run AI Advisory/);
  assert.match(ui, /onClick=\{\(\) => void runAdvisory\(\)\}/);
});

test('advisory uses explicit POST and CSRF', () => {
  const action = ui.slice(
    ui.indexOf('async function runAdvisory()'),
    ui.indexOf('async function handleTest('),
  );

  assert.match(action, /method: 'POST'/);
  assert.match(action, /X-CSRF-Token/);
  assert.match(action, /action: 'RUN_ADVISORY'/);
});

test('duplicate advisory requests are blocked', () => {
  assert.match(ui, /if \(advisoryLock.current\) return/);
  assert.match(ui, /advisoryLock.current = true/);
  assert.match(ui, /advisoryLock.current = false/);
  assert.match(ui, /disabled=\{runningAdvisory \|\| loading\}/);
});

test('advisory is not triggered on page load', () => {
  assert.match(ui, /useEffect\(\(\) => \{ void load\(\); \}/);
  assert.doesNotMatch(ui, /useEffect[^\n]*runAdvisory/);
});

test('offline and assisted modes are distinguished', () => {
  assert.match(ui, /AI_ASSISTED/);
  assert.match(ui, /External AI is disabled/);
});

test('AI explanations are not financial evidence', () => {
  assert.match(ui, /Rule-based findings/);
  assert.match(ui, /AI explanations/);
  assert.match(ui, /verified financial evidence/);
  assert.doesNotMatch(ui, /dangerouslySetInnerHTML/);
});

test('advisory errors are visible', () => {
  assert.match(ui, /Previous findings may be outdated/);
  assert.match(ui, /role="status"/);
});

test('structured advisory report keeps signal references visible', () => {
  assert.match(ui, /Structured advisory report/);
  assert.match(ui, /signalReferences/);
  assert.match(ui, /Signal references unavailable/);
  assert.match(ui, /Deterministic evidence/);
});