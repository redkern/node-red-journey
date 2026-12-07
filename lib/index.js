'use strict';

// Programmatic API of @redkern/node-red-journey (the Node-RED nodes live in nodes/journey.js).
const definition = require('../resources/definition.js');
const { createEngine, JourneyError } = require('./engine.js');
const { createRedisStore } = require('./store-redis.js');
const { createMemoryStore } = require('./store-memory.js');
const { createRegistry } = require('./metrics.js');
const { keysFor } = require('./keys.js');

module.exports = {
  compileSet: definition.compileSet,
  validate: definition.validate,
  schema: definition.SCHEMA,
  graph: definition.graph,
  createEngine,
  createRedisStore,
  createMemoryStore,
  createRegistry,
  keysFor,
  JourneyError
};
