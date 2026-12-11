'use strict';

/**
 * Two-level cache for monthly menu data:
 *   1. in-memory  - free, but only lives as long as a warm Lambda container
 *   2. S3         - survives cold starts. Alexa-hosted skills get a bucket for free and
 *                   expose it as S3_PERSISTENCE_BUCKET / S3_PERSISTENCE_REGION.
 * Without a bucket (e.g. local tests) only the in-memory layer is used.
 *
 * If a refresh fails (LINQ down / blocked), stale data is served rather than nothing.
 */

const memory = new Map(); // key -> { savedAt, value }

const BUCKET = process.env.S3_PERSISTENCE_BUCKET;
const REGION = process.env.S3_PERSISTENCE_REGION || process.env.AWS_REGION;
const PREFIX = 'lunchlinq-cache/';

let s3; // lazily created so local runs don't need the AWS SDK configured
function client() {
  if (!BUCKET) return null;
  if (!s3) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3 = new S3Client({ region: REGION });
  }
  return s3;
}

async function s3Get(key) {
  const c = client();
  if (!c) return null;
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  try {
    const res = await c.send(new GetObjectCommand({ Bucket: BUCKET, Key: PREFIX + key }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err.name !== 'NoSuchKey') console.warn('S3 cache read failed', key, err.message);
    return null;
  }
}

async function s3Put(key, entry) {
  const c = client();
  if (!c) return;
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  try {
    await c.send(new PutObjectCommand({
      Bucket: BUCKET, Key: PREFIX + key, Body: JSON.stringify(entry), ContentType: 'application/json',
    }));
  } catch (err) {
    console.warn('S3 cache write failed', key, err.message);
  }
}

/**
 * Returns the cached value for key if younger than ttlMs, else calls fetcher(),
 * stores the result, and returns it.
 */
async function getOrFetch(key, ttlMs, fetcher, now = Date.now()) {
  let entry = memory.get(key);
  if (!entry) {
    entry = await s3Get(key);
    if (entry) memory.set(key, entry);
  }
  if (entry && now - entry.savedAt < ttlMs) return entry.value;

  try {
    const value = await fetcher();
    const fresh = { savedAt: now, value };
    memory.set(key, fresh);
    await s3Put(key, fresh);
    return value;
  } catch (err) {
    if (entry) {
      console.warn(`Refresh failed for ${key}, serving cache from ${new Date(entry.savedAt).toISOString()}`, err.message);
      return entry.value;
    }
    throw err;
  }
}

function clearMemory() {
  memory.clear();
}

module.exports = { getOrFetch, clearMemory };
