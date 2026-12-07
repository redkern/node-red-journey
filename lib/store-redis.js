'use strict';

const { createCoord } = require('@redkern/node-red-kit/redis');

const CAS_RECORD_COMMAND = 'redkernJourneyCasRecord';
// Extends the kit CAS/queue script so transition bookkeeping commits atomically too.
const CAS_RECORD_SCRIPT = `
local function q_remove(base, id)
  local meta = redis.call('HGET', base .. ':meta', id)
  if not meta then return 0 end
  local m = cjson.decode(meta)
  for _, tag in ipairs(m.tags) do redis.call('SREM', base .. ':tag:' .. tag, id) end
  redis.call('ZREM', base .. ':due', id)
  redis.call('ZREM', base .. ':proc', id)
  redis.call('HDEL', base .. ':data', id)
  redis.call('HDEL', base .. ':meta', id)
  return 1
end

local function q_add(base, item)
  local exists = redis.call('HEXISTS', base .. ':meta', item.id) == 1
  if exists then
    if not item.onExists or item.onExists == 'keep' then return 'exists' end
    q_remove(base, item.id)
  end
  local tags = item.tags or {}
  local meta = { tags = tags, attempts = 0 }
  if item.expiresAt then meta.expiresAt = item.expiresAt end
  redis.call('HSET', base .. ':meta', item.id, cjson.encode(meta))
  redis.call('HSET', base .. ':data', item.id, item.data)
  redis.call('ZADD', base .. ':due', item.dueAt, item.id)
  for _, tag in ipairs(tags) do redis.call('SADD', base .. ':tag:' .. tag, item.id) end
end

local function q_cancel_tag(base, tag)
  local key = base .. ':tag:' .. tag
  local ids = redis.call('SMEMBERS', key)
  for _, id in ipairs(ids) do
    if q_remove(base, id) == 0 then redis.call('SREM', key, id) end
  end
end

local current = tonumber(redis.call('HGET', KEYS[1], 'rev') or '0')
if current ~= tonumber(ARGV[1]) then return { 0, current } end

local operation = cjson.decode(ARGV[2])
local record = cjson.decode(ARGV[3])
for field, value in pairs(operation.set or {}) do redis.call('HSET', KEYS[1], field, value) end
for _, field in ipairs(operation.unset or {}) do redis.call('HDEL', KEYS[1], field) end
redis.call('HSET', KEYS[1], 'rev', current + 1)

if operation.queue then
  for _, tag in ipairs(operation.queue.cancelTags or {}) do q_cancel_tag(KEYS[2], tag) end
  for _, id in ipairs(operation.queue.cancel or {}) do q_remove(KEYS[2], id) end
  for _, item in ipairs(operation.queue.add or {}) do q_add(KEYS[2], item) end
end

for _, change in ipairs(record.counts) do
  redis.call('HINCRBY', KEYS[3], change[1], change[2])
end
local fields = {}
for name, value in pairs(record.stream) do
  fields[#fields + 1] = name
  fields[#fields + 1] = tostring(value)
end
redis.call('XADD', KEYS[4], 'MAXLEN', '~', record.maxLen, '*', unpack(fields))
if record.expire ~= cjson.null then
  redis.call('PEXPIRE', record.expire.key, record.expire.ms)
elseif record.persist ~= cjson.null then
  redis.call('PERSIST', record.persist)
end
return { 1, current + 1 }
`;

/**
 * Store over a kit Redis handle (role shared). The extended CAS keeps
 * instance state, queue changes, counters, the transition stream and
 * final-marker TTL in one script.
 */
function createRedisStore(client) {
  const coord = createCoord(client);
  const isCluster = typeof client.nodes === 'function' && client.isCluster === true;
  if (typeof client[CAS_RECORD_COMMAND] !== 'function') {
    client.defineCommand(CAS_RECORD_COMMAND, { numberOfKeys: 4, lua: CAS_RECORD_SCRIPT });
  }

  return {
    kind: 'redis',
    readHash: (key) => coord.readHash(key),
    casHash: (key, options) => coord.casHash(key, options),
    async casHashAndRecord(key, options, record) {
      const [ok, rev] = await client[CAS_RECORD_COMMAND](
        key,
        options.queue.key,
        record.countsKey,
        record.streamKey,
        options.expectRev,
        JSON.stringify(options),
        JSON.stringify(record)
      );
      return { ok: ok === 1, rev };
    },
    delayedQueue: (key, options) => coord.delayedQueue(key, options),

    async after({ countsKey, counts = [], streamKey, stream, maxLen, expire, persist }) {
      const pipeline = client.pipeline();
      for (const [field, delta] of counts) pipeline.hincrby(countsKey, field, delta);
      if (stream) {
        const fields = [];
        for (const [name, value] of Object.entries(stream)) fields.push(name, String(value));
        pipeline.xadd(streamKey, 'MAXLEN', '~', String(maxLen), '*', ...fields);
      }
      if (expire) pipeline.pexpire(expire.key, expire.ms);
      if (persist) pipeline.persist(persist);
      const results = await pipeline.exec();
      const failed = results.find(([error]) => error);
      if (failed) throw failed[0];
    },

    async readCounts(key) {
      const raw = await client.hgetall(key);
      const out = {};
      for (const [field, value] of Object.entries(raw || {})) out[field] = Number(value);
      return out;
    },

    async writeCounts(key, counts) {
      const pipeline = client.pipeline();
      pipeline.del(key);
      const flat = [];
      for (const [field, value] of Object.entries(counts)) if (value) flat.push(field, String(value));
      if (flat.length) pipeline.hset(key, ...flat);
      await pipeline.exec();
    },

    async readStream(key, count) {
      const rows = await client.xrevrange(key, '+', '-', 'COUNT', count);
      return rows.map(([id, flat]) => {
        const entry = { id };
        for (let i = 0; i < flat.length; i += 2) entry[flat[i]] = flat[i + 1];
        return entry;
      });
    },

    /**
     * SCAN over instance keys. Cursor "0" starts, "0" in the result ends. In
     * cluster mode every master is scanned in turn ("<masterIndex>:<cursor>");
     * only the master owning the definition's slot returns keys.
     */
    async scan(pattern, cursor, count) {
      if (!isCluster) {
        const [next, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', count);
        return { cursor: next, keys };
      }
      const masters = client.nodes('master');
      let [index, inner] = String(cursor) === '0' ? [0, '0'] : String(cursor).split(':');
      index = Number(index);
      if (!masters[index]) return { cursor: '0', keys: [] };
      const [next, keys] = await masters[index].scan(inner, 'MATCH', pattern, 'COUNT', count);
      if (next !== '0') return { cursor: `${index}:${next}`, keys };
      return { cursor: index + 1 < masters.length ? `${index + 1}:0` : '0', keys };
    },

    async del(key) {
      await client.del(key);
    }
  };
}

module.exports = { createRedisStore };
