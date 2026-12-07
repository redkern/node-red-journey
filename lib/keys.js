'use strict';

// All keys of one definition share the hash tag {<defId>} so a transition,
// its timers and its actions change in one Redis Cluster slot (JRN-INS-1, JRN-NFR-3).
const ENTITY = /^[A-Za-z0-9._-]{1,96}$/;

function base(defId) {
  return `redkern:jrn:{${defId}}`;
}

function keysFor(defId) {
  const b = base(defId);
  return Object.freeze({
    instance: (entityId) => `${b}:i:${entityId}`,
    instancePattern: `${b}:i:*`,
    instancePrefix: `${b}:i:`,
    queue: `${b}:q`,
    counts: `${b}:c`,
    stream: `${b}:log`
  });
}

function isEntityId(value) {
  return typeof value === 'string' && ENTITY.test(value);
}

module.exports = { keysFor, isEntityId, ENTITY };
