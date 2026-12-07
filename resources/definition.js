/*
 * @redkern/node-red-journey: definition schema, validation, compilation and guards.
 * Shared by the runtime (require) and the editor (served as a palette resource).
 * No dependencies. JRN-DEF-1..6, JRN-NFR-1.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RedkernJourneyDefinition = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NAME = '^[A-Za-z_][A-Za-z0-9_.-]{0,63}$';
  var DEF_ID = '^[a-z0-9][a-z0-9-]{0,62}$';
  var DURATION = '^[1-9][0-9]{0,5}(m|h|d)$';
  var PATH = '^(payload|vars)(\\.[A-Za-z0-9_-]+)+$';
  var FIELD = '^[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+)*$';
  var VARS_PATH = '^vars(\\.[A-Za-z0-9_-]+)+$';
  var OPS = ['eq', 'ne', 'in', 'nin', 'gt', 'gte', 'lt', 'lte', 'exists'];
  var REENROLL = ['never', 'after_final', 'restart'];
  var RESERVED_STATES = ['exited'];
  var FORBIDDEN_SEGMENTS = ['__proto__', 'prototype', 'constructor'];
  var MIN_DURATION_MS = 60 * 1000;
  var MAX_DURATION_MS = 365 * 24 * 3600 * 1000;
  var MAX_RETAIN_MS = 3650 * 24 * 3600 * 1000;
  var DAY_MS = 24 * 3600 * 1000;
  var DEFAULT_RETAIN_NEVER_MS = 90 * DAY_MS;
  var DEFAULT_RETAIN_OTHER_MS = DAY_MS;
  var MAX_PREVIOUS = 2;
  var UNIT_MS = { m: 60000, h: 3600000, d: 86400000 };

  var condition = {
    type: 'object',
    required: ['field', 'op'],
    additionalProperties: false,
    properties: {
      field: { type: 'string', pattern: FIELD, maxLength: 256 },
      op: { enum: OPS },
      value: {}
    }
  };
  var anyGroup = {
    type: 'object',
    required: ['any'],
    additionalProperties: false,
    properties: { any: { type: 'array', minItems: 1, maxItems: 16, items: condition } }
  };
  var actionList = { type: 'array', maxItems: 16, items: { type: 'string', pattern: NAME } };
  var transition = {
    type: 'object',
    required: ['to'],
    additionalProperties: false,
    properties: {
      to: { type: 'string', pattern: NAME },
      when: { type: 'array', minItems: 1, maxItems: 16, items: { anyOf: [condition, anyGroup] } },
      set: {
        type: 'object',
        maxProperties: 32,
        additionalProperties: false,
        patternProperties: {}
      },
      actions: actionList,
      description: { type: 'string', maxLength: 500 }
    }
  };
  transition.properties.set.patternProperties[VARS_PATH] = { type: 'string', pattern: PATH, maxLength: 256 };
  var timer = {
    type: 'object',
    required: ['in', 'to'],
    additionalProperties: false,
    properties: {
      in: { type: 'string', pattern: DURATION },
      to: { type: 'string', pattern: NAME },
      actions: actionList
    }
  };
  var onMap = { type: 'object', maxProperties: 32, additionalProperties: false, patternProperties: {} };
  onMap.patternProperties[NAME] = {
    anyOf: [transition, { type: 'array', minItems: 1, maxItems: 8, items: transition }]
  };
  var state = {
    type: 'object',
    additionalProperties: false,
    properties: {
      enter: actionList,
      on: onMap,
      after: { type: 'array', maxItems: 4, items: timer },
      final: { type: 'boolean' },
      retain: { type: 'string', pattern: DURATION },
      description: { type: 'string', maxLength: 500 }
    }
  };
  var states = { type: 'object', minProperties: 1, maxProperties: 64, additionalProperties: false, patternProperties: {} };
  states.patternProperties[NAME] = state;
  var migrationStates = { type: 'object', additionalProperties: false, patternProperties: {} };
  migrationStates.patternProperties[NAME] = { type: 'string', pattern: NAME };
  var migrations = { type: 'object', additionalProperties: false, patternProperties: {} };
  migrations.patternProperties['^[1-9][0-9]{0,8}$'] = {
    type: 'object',
    required: ['states'],
    additionalProperties: false,
    properties: { states: migrationStates }
  };

  var SCHEMA = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://redkern.com/schemas/journey/definition-1.json',
    title: 'redkern journey definition',
    type: 'object',
    required: ['id', 'version', 'entity', 'initial', 'states'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', pattern: DEF_ID },
      version: { type: 'integer', minimum: 1, maximum: 999999999 },
      entity: { type: 'string', pattern: NAME },
      description: { type: 'string', maxLength: 1000 },
      initial: { type: 'string', pattern: NAME },
      reenroll: { enum: REENROLL },
      retainFinal: { type: 'string', pattern: DURATION },
      onExit: { type: 'string', pattern: NAME },
      onRemoved: { enum: ['exit'] },
      migrations: migrations,
      states: states
    }
  };

  // ---------------------------------------------------------------------------
  // Minimal JSON Schema (draft-07 subset) validator: type, enum, pattern,
  // minLength/maxLength, minimum/maximum, required, properties,
  // patternProperties, additionalProperties, min/maxProperties, items,
  // min/maxItems, anyOf. Enough for SCHEMA; no dependencies (JRN-NFR-1).
  // ---------------------------------------------------------------------------
  function pointer(path) {
    if (!path.length) return '/';
    return '/' + path.map(function (p) { return String(p).replace(/~/g, '~0').replace(/\//g, '~1'); }).join('/');
  }

  function typeOf(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
    return typeof value;
  }

  function typeMatches(expected, value) {
    var actual = typeOf(value);
    if (expected === 'number') return actual === 'number' || actual === 'integer';
    return expected === actual;
  }

  function validateSchema(schema, value, path, errors) {
    if (schema.anyOf) {
      var best = null;
      for (var i = 0; i < schema.anyOf.length; i++) {
        var branchErrors = [];
        validateSchema(schema.anyOf[i], value, path, branchErrors);
        if (!branchErrors.length) return;
        var branchType = schema.anyOf[i].type;
        var typeOk = !branchType || typeMatches(branchType, value);
        var score = (typeOk ? 0 : 1000) + branchErrors.length;
        if (!best || score < best.score) best = { score: score, errors: branchErrors };
      }
      Array.prototype.push.apply(errors, best.errors);
      return;
    }
    if (schema.type && !typeMatches(schema.type, value)) {
      errors.push({ path: pointer(path), code: 'TYPE', message: 'must be ' + (schema.type === 'integer' ? 'an integer' : 'a' + (/^[aeiou]/.test(schema.type) ? 'n ' : ' ') + schema.type) });
      return;
    }
    if (schema.enum && schema.enum.indexOf(value) === -1) {
      errors.push({ path: pointer(path), code: 'ENUM', message: 'must be one of: ' + schema.enum.join(', ') });
      return;
    }
    if (typeof value === 'string') {
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push({ path: pointer(path), code: 'MIN_LENGTH', message: 'must have at least ' + schema.minLength + ' characters' });
      if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push({ path: pointer(path), code: 'MAX_LENGTH', message: 'must have at most ' + schema.maxLength + ' characters' });
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push({ path: pointer(path), code: 'PATTERN', message: 'must match ' + schema.pattern });
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path: pointer(path), code: 'MINIMUM', message: 'must be >= ' + schema.minimum });
      if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path: pointer(path), code: 'MAXIMUM', message: 'must be <= ' + schema.maximum });
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path: pointer(path), code: 'MIN_ITEMS', message: 'must have at least ' + schema.minItems + ' items' });
      if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path: pointer(path), code: 'MAX_ITEMS', message: 'must have at most ' + schema.maxItems + ' items' });
      if (schema.items) {
        for (var j = 0; j < value.length; j++) validateSchema(schema.items, value[j], path.concat(j), errors);
      }
    }
    if (typeOf(value) === 'object') {
      var keys = Object.keys(value);
      if (schema.minProperties !== undefined && keys.length < schema.minProperties) errors.push({ path: pointer(path), code: 'MIN_PROPERTIES', message: 'must have at least ' + schema.minProperties + ' properties' });
      if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) errors.push({ path: pointer(path), code: 'MAX_PROPERTIES', message: 'must have at most ' + schema.maxProperties + ' properties' });
      (schema.required || []).forEach(function (name) {
        if (!Object.prototype.hasOwnProperty.call(value, name)) errors.push({ path: pointer(path.concat(name)), code: 'REQUIRED', message: 'is required' });
      });
      keys.forEach(function (key) {
        var child = path.concat(key);
        var matched = false;
        if (schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          matched = true;
          validateSchema(schema.properties[key], value[key], child, errors);
        }
        if (schema.patternProperties) {
          Object.keys(schema.patternProperties).forEach(function (pattern) {
            if (new RegExp(pattern).test(key)) {
              matched = true;
              validateSchema(schema.patternProperties[pattern], value[key], child, errors);
            }
          });
        }
        if (!matched && schema.additionalProperties !== undefined) {
          if (schema.additionalProperties === false) {
            errors.push({ path: pointer(child), code: 'UNKNOWN_PROPERTY', message: 'is not allowed' + (schema.patternProperties && !schema.properties ? ' (invalid name)' : '') });
          } else if (typeof schema.additionalProperties === 'object') {
            validateSchema(schema.additionalProperties, value[key], child, errors);
          }
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Durations and paths
  // ---------------------------------------------------------------------------
  function parseDuration(text) {
    var match = typeof text === 'string' && /^([1-9][0-9]{0,5})(m|h|d)$/.exec(text);
    if (!match) return null;
    return Number(match[1]) * UNIT_MS[match[2]];
  }

  function splitField(field) {
    var parts = field.split('.');
    if (parts[0] === 'vars' || parts[0] === 'payload') return { root: parts[0], parts: parts.slice(1) };
    return { root: 'payload', parts: parts };
  }

  function hasForbidden(path) {
    return path.split('.').some(function (p) { return FORBIDDEN_SEGMENTS.indexOf(p) !== -1; });
  }

  function getPath(source, parts) {
    var current = source;
    for (var i = 0; i < parts.length; i++) {
      if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, parts[i])) return undefined;
      current = current[parts[i]];
    }
    return current;
  }

  // ---------------------------------------------------------------------------
  // Semantic validation (JRN-DEF-2, JRN-DEF-3, JRN-DEF-5, JRN-DEF-6)
  // ---------------------------------------------------------------------------
  function normalizeOn(on) {
    var result = {};
    Object.keys(on || {}).forEach(function (event) {
      result[event] = Array.isArray(on[event]) ? on[event] : [on[event]];
    });
    return result;
  }

  function checkCondition(cond, path, errors) {
    if (hasForbidden(cond.field)) errors.push({ path: pointer(path.concat('field')), code: 'FORBIDDEN_PATH', message: 'must not reference __proto__, prototype or constructor' });
    var op = cond.op;
    var has = Object.prototype.hasOwnProperty.call(cond, 'value');
    if (op === 'exists') {
      if (has && typeof cond.value !== 'boolean') errors.push({ path: pointer(path.concat('value')), code: 'GUARD_VALUE', message: 'exists takes true or false' });
      return;
    }
    if (!has) {
      errors.push({ path: pointer(path.concat('value')), code: 'REQUIRED', message: 'is required for op ' + op });
      return;
    }
    var v = cond.value;
    if (op === 'in' || op === 'nin') {
      if (!Array.isArray(v) || v.length === 0 || v.length > 256 || v.some(function (x) { return x !== null && typeof x === 'object'; })) {
        errors.push({ path: pointer(path.concat('value')), code: 'GUARD_VALUE', message: op + ' takes a non-empty array (max 256) of scalars' });
      }
    } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      if (typeof v !== 'number' && typeof v !== 'string') errors.push({ path: pointer(path.concat('value')), code: 'GUARD_VALUE', message: op + ' takes a number or a string' });
    } else if (v !== null && typeof v === 'object') {
      errors.push({ path: pointer(path.concat('value')), code: 'GUARD_VALUE', message: op + ' takes a scalar value' });
    }
  }

  function checkRetain(text, path, errors) {
    var ms = parseDuration(text);
    if (ms === null || ms < MIN_DURATION_MS || ms > MAX_RETAIN_MS) {
      errors.push({ path: pointer(path), code: 'DURATION_RANGE', message: 'must be from 1m to 3650d' });
    }
  }

  function semanticCheck(def, errors) {
    if (def.retainFinal !== undefined) checkRetain(def.retainFinal, ['retainFinal'], errors);
    var stateNames = Object.keys(def.states);
    var path = function () { return Array.prototype.slice.call(arguments); };
    RESERVED_STATES.forEach(function (name) {
      if (Object.prototype.hasOwnProperty.call(def.states, name)) errors.push({ path: pointer(['states', name]), code: 'RESERVED_STATE', message: '"' + name + '" is a reserved pseudo-state' });
    });
    if (!Object.prototype.hasOwnProperty.call(def.states, def.initial)) {
      errors.push({ path: '/initial', code: 'UNKNOWN_STATE', message: 'state "' + def.initial + '" is not defined' });
      return;
    }
    if (def.states[def.initial].final) errors.push({ path: '/initial', code: 'INITIAL_FINAL', message: 'initial state must not be final' });
    var edges = {};
    stateNames.forEach(function (name) {
      var s = def.states[name];
      edges[name] = [];
      var on = normalizeOn(s.on);
      if (s.final) {
        if (Object.keys(on).length) errors.push({ path: pointer(['states', name, 'on']), code: 'FINAL_HAS_TRANSITIONS', message: 'final state must not have transitions' });
        if (s.after && s.after.length) errors.push({ path: pointer(['states', name, 'after']), code: 'FINAL_HAS_TRANSITIONS', message: 'final state must not have timers' });
      }
      if (s.retain !== undefined) {
        if (!s.final) errors.push({ path: pointer(['states', name, 'retain']), code: 'RETAIN_NOT_FINAL', message: 'retain is only allowed on final states' });
        checkRetain(s.retain, ['states', name, 'retain'], errors);
      }
      Object.keys(on).forEach(function (event) {
        var list = on[event];
        var isArray = Array.isArray(s.on[event]);
        list.forEach(function (t, i) {
          var base = isArray ? ['states', name, 'on', event, i] : ['states', name, 'on', event];
          if (!Object.prototype.hasOwnProperty.call(def.states, t.to)) {
            errors.push({ path: pointer(base.concat('to')), code: 'UNKNOWN_STATE', message: 'state "' + t.to + '" is not defined' });
          } else edges[name].push(t.to);
          (t.when || []).forEach(function (c, ci) {
            if (c.any) c.any.forEach(function (ac, ai) { checkCondition(ac, base.concat('when', ci, 'any', ai), errors); });
            else checkCondition(c, base.concat('when', ci), errors);
          });
          Object.keys(t.set || {}).forEach(function (target) {
            if (hasForbidden(target) || hasForbidden(t.set[target])) errors.push({ path: pointer(base.concat('set', target)), code: 'FORBIDDEN_PATH', message: 'must not reference __proto__, prototype or constructor' });
          });
          if (isArray && !t.when && i < list.length - 1) {
            errors.push({ path: pointer(base), code: 'UNREACHABLE_VARIANT', message: 'variant without "when" makes the following variants unreachable' });
          }
        });
      });
      (s.after || []).forEach(function (t, i) {
        var base = ['states', name, 'after', i];
        var ms = parseDuration(t.in);
        if (ms === null || ms < MIN_DURATION_MS || ms > MAX_DURATION_MS) {
          errors.push({ path: pointer(base.concat('in')), code: 'DURATION_RANGE', message: 'must be from 1m to 365d' });
        }
        if (!Object.prototype.hasOwnProperty.call(def.states, t.to)) {
          errors.push({ path: pointer(base.concat('to')), code: 'UNKNOWN_STATE', message: 'state "' + t.to + '" is not defined' });
        } else edges[name].push(t.to);
      });
    });
    // reachability from initial
    var seen = {};
    var stack = [def.initial];
    while (stack.length) {
      var cur = stack.pop();
      if (seen[cur]) continue;
      seen[cur] = true;
      (edges[cur] || []).forEach(function (n) { if (!seen[n]) stack.push(n); });
    }
    stateNames.forEach(function (name) {
      if (!seen[name]) errors.push({ path: pointer(['states', name]), code: 'UNREACHABLE_STATE', message: 'state is not reachable from "' + def.initial + '"' });
    });
    // every non-final state has a path to a final state
    var finals = stateNames.filter(function (n) { return def.states[n].final; });
    if (!finals.length) errors.push({ path: '/states', code: 'NO_FINAL_STATE', message: 'at least one state must be final' });
    var canFinish = {};
    finals.forEach(function (n) { canFinish[n] = true; });
    var changed = true;
    while (changed) {
      changed = false;
      stateNames.forEach(function (n) {
        if (canFinish[n]) return;
        if ((edges[n] || []).some(function (m) { return canFinish[m]; })) { canFinish[n] = true; changed = true; }
      });
    }
    stateNames.forEach(function (n) {
      if (!canFinish[n] && seen[n]) errors.push({ path: pointer(['states', n]), code: 'NO_PATH_TO_FINAL', message: 'state has no path to a final state' });
    });
    void path;
  }

  // ---------------------------------------------------------------------------
  // Compile
  // ---------------------------------------------------------------------------
  function collectActions(def) {
    var list = [];
    function add(name) { if (list.indexOf(name) === -1) list.push(name); }
    Object.keys(def.states).forEach(function (name) {
      var s = def.states[name];
      (s.enter || []).forEach(add);
      var on = normalizeOn(s.on);
      Object.keys(on).forEach(function (event) { on[event].forEach(function (t) { (t.actions || []).forEach(add); }); });
      (s.after || []).forEach(function (t) { (t.actions || []).forEach(add); });
    });
    if (def.onExit) add(def.onExit);
    return list;
  }

  function compileOne(def) {
    var compiledStates = {};
    Object.keys(def.states).forEach(function (name) {
      var s = def.states[name];
      compiledStates[name] = {
        name: name,
        final: s.final === true,
        retainMs: s.retain !== undefined ? parseDuration(s.retain) : null,
        enter: (s.enter || []).slice(),
        on: normalizeOn(s.on),
        after: (s.after || []).map(function (t, i) {
          return { index: i, in: t.in, ms: parseDuration(t.in), to: t.to, actions: (t.actions || []).slice() };
        })
      };
    });
    return {
      id: def.id,
      version: def.version,
      entity: def.entity,
      description: def.description || '',
      initial: def.initial,
      reenroll: def.reenroll || 'never',
      retainFinalMs: def.retainFinal !== undefined
        ? parseDuration(def.retainFinal)
        : (def.reenroll || 'never') === 'never' ? DEFAULT_RETAIN_NEVER_MS : DEFAULT_RETAIN_OTHER_MS,
      onExit: def.onExit || null,
      onRemoved: def.onRemoved || null,
      migrations: def.migrations || {},
      states: compiledStates,
      actions: collectActions(def),
      events: Object.keys(compiledStates).reduce(function (acc, n) {
        Object.keys(compiledStates[n].on).forEach(function (e) { if (acc.indexOf(e) === -1) acc.push(e); });
        return acc;
      }, []),
      source: def
    };
  }

  function validate(def) {
    var errors = [];
    validateSchema(SCHEMA, def, [], errors);
    if (!errors.length) semanticCheck(def, errors);
    return errors;
  }

  function prefixErrors(errors, prefix) {
    return errors.map(function (e) {
      return { path: prefix + (e.path === '/' ? '' : e.path), code: e.code, message: e.message };
    });
  }

  function parseJson(text, label) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, errors: [{ path: label + '/', code: 'EMPTY', message: 'definition is empty' }] };
    }
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      return { ok: false, errors: [{ path: label + '/', code: 'JSON_SYNTAX', message: String(error && error.message || error) }] };
    }
  }

  /**
   * Compile the current definition plus up to two previous versions (JRN-VER-1).
   * Paths in errors are prefixed with "definition" or "previous/<i>".
   */
  function compileSet(input) {
    var errors = [];
    var current = typeof input.definition === 'string' ? parseJson(input.definition, 'definition') : { ok: true, value: input.definition };
    var previousRaw = input.previous === undefined || input.previous === null || input.previous === '' ? '[]' : input.previous;
    var previous = typeof previousRaw === 'string' ? parseJson(previousRaw, 'previous') : { ok: true, value: previousRaw };
    if (!current.ok) errors = errors.concat(current.errors);
    if (!previous.ok) errors = errors.concat(previous.errors);
    if (errors.length) return { ok: false, errors: errors };
    if (!Array.isArray(previous.value)) return { ok: false, errors: [{ path: 'previous/', code: 'TYPE', message: 'must be an array of definitions' }] };
    if (previous.value.length > MAX_PREVIOUS) errors.push({ path: 'previous/', code: 'MAX_ITEMS', message: 'at most ' + MAX_PREVIOUS + ' previous versions are kept' });
    errors = errors.concat(prefixErrors(validate(current.value), 'definition'));
    previous.value.forEach(function (d, i) { errors = errors.concat(prefixErrors(validate(d), 'previous/' + i)); });
    if (errors.length) return { ok: false, errors: errors };
    var cur = current.value;
    var versions = {};
    versions[cur.version] = compileOne(cur);
    previous.value.forEach(function (d, i) {
      if (d.id !== cur.id) errors.push({ path: 'previous/' + i + '/id', code: 'ID_MISMATCH', message: 'must equal the current id "' + cur.id + '"' });
      if (d.version >= cur.version) errors.push({ path: 'previous/' + i + '/version', code: 'VERSION_ORDER', message: 'must be lower than the current version ' + cur.version });
      if (versions[d.version]) errors.push({ path: 'previous/' + i + '/version', code: 'VERSION_DUPLICATE', message: 'version ' + d.version + ' is defined twice' });
      else versions[d.version] = compileOne(d);
    });
    Object.keys(cur.migrations || {}).forEach(function (v) {
      if (Number(v) >= cur.version) errors.push({ path: 'definition/migrations/' + v, code: 'MIGRATION_VERSION', message: 'migration source version must be lower than ' + cur.version });
      var map = cur.migrations[v].states;
      Object.keys(map).forEach(function (from) {
        if (!Object.prototype.hasOwnProperty.call(cur.states, map[from])) {
          errors.push({ path: 'definition/migrations/' + v + '/states/' + from, code: 'UNKNOWN_STATE', message: 'target state "' + map[from] + '" is not defined in version ' + cur.version });
        }
      });
    });
    if (errors.length) return { ok: false, errors: errors };
    var actions = [];
    var ordered = [cur.version].concat(Object.keys(versions).map(Number).filter(function (v) { return v !== cur.version; }).sort(function (a, b) { return b - a; }));
    ordered.forEach(function (v) { versions[v].actions.forEach(function (a) { if (actions.indexOf(a) === -1) actions.push(a); }); });
    return { ok: true, id: cur.id, current: versions[cur.version], versions: versions, versionList: ordered, actions: actions };
  }

  // ---------------------------------------------------------------------------
  // Guards and set (runtime; JRN-DEF-3, JRN-DEF-4)
  // ---------------------------------------------------------------------------
  function compare(op, actual, expected) {
    switch (op) {
      case 'eq': return actual === expected;
      case 'ne': return actual !== expected;
      case 'in': return actual !== undefined && expected.indexOf(actual) !== -1;
      case 'nin': return expected.indexOf(actual) === -1;
      case 'exists': return expected === false ? actual === undefined || actual === null : actual !== undefined && actual !== null;
      default:
        if (typeof actual !== typeof expected || (typeof actual !== 'number' && typeof actual !== 'string')) return false;
        if (op === 'gt') return actual > expected;
        if (op === 'gte') return actual >= expected;
        if (op === 'lt') return actual < expected;
        return actual <= expected;
    }
  }

  function evalCondition(cond, ctx) {
    var ref = splitField(cond.field);
    var actual = getPath(ref.root === 'vars' ? ctx.vars : ctx.payload, ref.parts);
    var expected = cond.op === 'exists' && cond.value === undefined ? true : cond.value;
    return compare(cond.op, actual, expected);
  }

  function evaluateWhen(when, ctx) {
    if (!when) return true;
    for (var i = 0; i < when.length; i++) {
      var c = when[i];
      var ok = c.any ? c.any.some(function (x) { return evalCondition(x, ctx); }) : evalCondition(c, ctx);
      if (!ok) return false;
    }
    return true;
  }

  function applySet(set, vars, ctx) {
    var result = JSON.parse(JSON.stringify(vars || {}));
    Object.keys(set || {}).forEach(function (target) {
      var source = splitField(set[target]);
      var value = getPath(source.root === 'vars' ? ctx.vars : ctx.payload, source.parts);
      var parts = target.split('.').slice(1);
      var node = result;
      for (var i = 0; i < parts.length - 1; i++) {
        if (!Object.prototype.hasOwnProperty.call(node, parts[i]) || node[parts[i]] === null || typeof node[parts[i]] !== 'object' || Array.isArray(node[parts[i]])) node[parts[i]] = {};
        node = node[parts[i]];
      }
      if (value === undefined) delete node[parts[parts.length - 1]];
      else node[parts[parts.length - 1]] = value;
    });
    return result;
  }

  function selectTransition(variants, ctx) {
    for (var i = 0; i < variants.length; i++) {
      if (evaluateWhen(variants[i].when, ctx)) return variants[i];
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Diagram graph (JRN-UI-1, JRN-UI-3)
  // ---------------------------------------------------------------------------
  function graph(compiled) {
    var nodes = [];
    var edges = [];
    Object.keys(compiled.states).forEach(function (name) {
      var s = compiled.states[name];
      nodes.push({ id: name, initial: name === compiled.initial, final: s.final, enter: s.enter });
      Object.keys(s.on).forEach(function (event) {
        s.on[event].forEach(function (t) {
          edges.push({ from: name, to: t.to, kind: 'event', label: event + (t.when ? ' [?]' : '') });
        });
      });
      s.after.forEach(function (t) { edges.push({ from: name, to: t.to, kind: 'timer', label: 'after ' + t.in }); });
    });
    return { nodes: nodes, edges: edges };
  }

  return {
    SCHEMA: SCHEMA,
    OPS: OPS,
    REENROLL: REENROLL,
    MAX_PREVIOUS: MAX_PREVIOUS,
    validateSchema: function (schema, value) { var errors = []; validateSchema(schema, value, [], errors); return errors; },
    validate: validate,
    compileSet: compileSet,
    parseDuration: parseDuration,
    evaluateWhen: evaluateWhen,
    selectTransition: selectTransition,
    applySet: applySet,
    graph: graph
  };
});
