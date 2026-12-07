'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const D = require('../../resources/definition.js');
const { onboarding } = require('./fixtures.js');

function errorsOf(def, previous) {
  const r = D.compileSet({ definition: def, previous });
  return r.ok ? [] : r.errors;
}

test('JRN-DEF-1: spec example compiles with actions in order', () => {
  const r = D.compileSet({ definition: JSON.stringify(onboarding()) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.actions, ['welcome_push', 'reminder_sms', 'give_bonus']);
  assert.equal(r.current.reenroll, 'never');
});

test('JRN-DEF-1: unknown root field and bad JSON report a path', () => {
  const def = onboarding();
  def.extra = 1;
  assert.deepEqual(errorsOf(def).map((e) => e.path), ['definition/extra']);
  const syntax = D.compileSet({ definition: '{"id":' });
  assert.equal(syntax.ok, false);
  assert.equal(syntax.errors[0].code, 'JSON_SYNTAX');
});

test('JRN-DEF-2: variants as array, first true "when" wins; default variant must be last', () => {
  const def = onboarding();
  def.states.welcomed.on.trip_completed = [
    { to: 'activated' },
    { to: 'reminded', when: [{ field: 'city', op: 'eq', value: 'kyiv' }] }
  ];
  const errors = errorsOf(def);
  assert.equal(errors[0].code, 'UNREACHABLE_VARIANT');
  assert.equal(errors[0].path, 'definition/states/welcomed/on/trip_completed/0');
  def.states.welcomed.on.trip_completed.reverse();
  assert.deepEqual(errorsOf(def), []);
});

test('JRN-DEF-3: guards without JSONata, and/any, ops', () => {
  const when = [
    { field: 'payload.city', op: 'in', value: ['kyiv', 'lviv'] },
    { any: [{ field: 'vars.trips', op: 'gte', value: 3 }, { field: 'vip', op: 'eq', value: true }] }
  ];
  assert.equal(D.evaluateWhen(when, { payload: { city: 'kyiv', vip: true }, vars: {} }), true);
  assert.equal(D.evaluateWhen(when, { payload: { city: 'kyiv' }, vars: { trips: 1 } }), false);
  assert.equal(D.evaluateWhen([{ field: 'x', op: 'exists' }], { payload: {}, vars: {} }), false);
  assert.equal(D.evaluateWhen([{ field: 'x', op: 'exists', value: false }], { payload: {}, vars: {} }), true);
  assert.equal(D.evaluateWhen([{ field: 'n', op: 'gt', value: 5 }], { payload: { n: '9' }, vars: {} }), false, 'no type coercion');
  assert.equal(D.evaluateWhen([{ field: 'constructor', op: 'exists' }], { payload: {}, vars: {} }), false);
  const def = onboarding();
  def.states.welcomed.on.trip_completed.when = [{ field: 'a', op: 'like', value: 1 }];
  assert.equal(errorsOf(def)[0].path, 'definition/states/welcomed/on/trip_completed/when/0/op');
  def.states.welcomed.on.trip_completed.when = [{ any: [{ any: [] }] }];
  assert.ok(errorsOf(def).length > 0, 'depth is limited to 2');
});

test('JRN-DEF-4: set copies event values into vars; vars paths only', () => {
  assert.deepEqual(D.applySet({ 'vars.first.at': 'payload.ts' }, { a: 1 }, { payload: { ts: 7 }, vars: {} }), { a: 1, first: { at: 7 } });
  const def = onboarding();
  def.states.welcomed.on.trip_completed.set = { 'payload.x': 'payload.ts' };
  assert.equal(errorsOf(def)[0].code, 'UNKNOWN_PROPERTY');
});

test('JRN-DEF-5: timer durations 1m..365d, at most 4 per state', () => {
  assert.equal(D.parseDuration('30m'), 1800000);
  assert.equal(D.parseDuration('72h'), 72 * 3600000);
  const def = onboarding();
  def.states.welcomed.after[0].in = '366d';
  assert.equal(errorsOf(def)[0].code, 'DURATION_RANGE');
  def.states.welcomed.after = Array.from({ length: 5 }, () => ({ in: '1h', to: 'reminded' }));
  assert.equal(errorsOf(def)[0].code, 'MAX_ITEMS');
});

test('JRN-DEF-6: reachability, path to final, final without transitions', () => {
  const def = onboarding();
  def.states.orphan = { final: true };
  def.states.loop = { on: { x: { to: 'loop' } } };
  def.states.reminded.on.go_loop = { to: 'loop' };
  def.states.activated.on = { again: { to: 'welcomed' } };
  const codes = errorsOf(def).map((e) => `${e.code} ${e.path}`);
  assert.ok(codes.includes('UNREACHABLE_STATE definition/states/orphan'));
  assert.ok(codes.includes('NO_PATH_TO_FINAL definition/states/loop'));
  assert.ok(codes.includes('FINAL_HAS_TRANSITIONS definition/states/activated/on'));
});

test('JRN-DEF-6: unknown target state and reserved pseudo-state', () => {
  const def = onboarding();
  def.states.welcomed.after[0].to = 'nowhere';
  assert.equal(errorsOf(def)[0].path, 'definition/states/welcomed/after/0/to');
  const reserved = onboarding();
  reserved.states.exited = { final: true };
  reserved.states.welcomed.on.leave = { to: 'exited' };
  assert.equal(errorsOf(reserved)[0].code, 'RESERVED_STATE');
});

test('JRN-INS-2: retainFinal and retain are validated and compiled', () => {
  const def = onboarding();
  assert.equal(D.compileSet({ definition: def }).current.retainFinalMs, 90 * 86400000);
  def.reenroll = 'restart';
  assert.equal(D.compileSet({ definition: def }).current.retainFinalMs, 86400000);
  def.retainFinal = '30d';
  def.states.expired.retain = '7d';
  const r = D.compileSet({ definition: def });
  assert.equal(r.current.retainFinalMs, 30 * 86400000);
  assert.equal(r.current.states.expired.retainMs, 7 * 86400000);
  def.states.welcomed.retain = '1d';
  assert.equal(errorsOf(def)[0].code, 'RETAIN_NOT_FINAL');
  delete def.states.welcomed.retain;
  def.retainFinal = '4000d';
  assert.equal(errorsOf(def)[0].path, 'definition/retainFinal');
});

test('JRN-DEF-6: schema in the repo equals the embedded schema', () => {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '../../resources/schema.json'), 'utf8'));
  assert.deepEqual(file, JSON.parse(JSON.stringify(D.SCHEMA)));
});

test('JRN-VER-1: up to two previous versions, ordered, same id', () => {
  const r = D.compileSet({ definition: onboarding(4), previous: [onboarding(3), onboarding(2)] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.versionList, [4, 3, 2]);
  assert.equal(errorsOf(onboarding(4), [onboarding(3), onboarding(2), onboarding(1)])[0].code, 'MAX_ITEMS');
  assert.equal(errorsOf(onboarding(3), [onboarding(3)])[0].code, 'VERSION_ORDER');
  const other = onboarding(2);
  other.id = 'other';
  assert.equal(errorsOf(onboarding(3), [other])[0].code, 'ID_MISMATCH');
});

test('JRN-VER-3: migration targets must exist in the current version', () => {
  const def = onboarding(4);
  def.migrations = { 2: { states: { welcomed: 'gone' } } };
  assert.equal(errorsOf(def)[0].path, 'definition/migrations/2/states/welcomed');
});

test('JRN-UI-1: graph for the diagram', () => {
  const g = D.graph(D.compileSet({ definition: onboarding() }).current);
  assert.equal(g.nodes.length, 4);
  assert.deepEqual(g.edges.filter((e) => e.kind === 'timer').map((e) => e.label), ['after 72h', 'after 7d']);
});
