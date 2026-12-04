import {
  closeSync, fstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writevSync,
} from 'node:fs';
import {
  mkdir as mkdirAsync,
  open as openAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_TRACKED_CACHE_FILES = 16;
const lastWritesByPath = new Map();
const pendingAsyncCacheWrites = new Map();
const pendingAsyncJsonWrites = new Map();

function isSameFile(a, b) {
  return b.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function readReusableBytes(filePath, expected) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const before = fstatSync(fd, { bigint: true });
    if (!isSameFile(before, expected) || before.ctimeNs !== expected.ctimeNs) return null;
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    return isSameFile(before, after) && before.ctimeNs === after.ctimeNs &&
      BigInt(bytes.length) === after.size ? bytes : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 只复用上次确认写入的步骤字节。扫描器用新数组替换变更步骤，每次仍重新序列化会话元数据。
export function writeTrajectoryCacheFile(filePath, data) {
  const previous = lastWritesByPath.get(filePath) || null;
  const bytes = previous ? readReusableBytes(filePath, previous.file) : null;
  const ranges = new WeakMap();
  const parts = [];
  let position = 0;
  function append(part) {
    const buffer = typeof part === 'string' ? Buffer.from(part) : part;
    parts.push(buffer);
    position += buffer.length;
  }

  append('{');
  let separator = '';
  for (const [id, entry] of Object.entries(data)) {
    const { steps, ...metadata } = entry;
    const header = JSON.stringify(metadata);
    append(`${separator}${JSON.stringify(id)}:${header.slice(0, -1)}${header === '{}' ? '' : ','}"steps":`);
    const range = bytes && previous.ranges.get(steps);
    const start = position;
    append(range ? bytes.subarray(range.start, range.end) : JSON.stringify(steps));
    ranges.set(steps, { start, end: position });
    append('}');
    separator = ',';
  }
  append('}');

  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const fd = openSync(temporaryPath, 'wx');
    try {
      // 按块写入，避免再复制一份完整缓存到连续缓冲区。
      const batchSize = 256;
      for (let i = 0; i < parts.length; i += batchSize) {
        const batch = parts.slice(i, i + batchSize);
        const length = batch.reduce((sum, part) => sum + part.length, 0);
        if (writevSync(fd, batch) !== length) throw new Error('Incomplete cache write');
      }
    } finally {
      closeSync(fd);
    }
    const written = statSync(temporaryPath, { bigint: true });
    renameSync(temporaryPath, filePath);
    renamed = true;
    const file = statSync(filePath, { bigint: true });
    lastWritesByPath.delete(filePath);
    if (isSameFile(written, file)) {
      if (lastWritesByPath.size >= MAX_TRACKED_CACHE_FILES) {
        const oldestPath = lastWritesByPath.keys().next().value;
        if (oldestPath !== undefined) lastWritesByPath.delete(oldestPath);
      }
      lastWritesByPath.set(filePath, { filePath, file, ranges });
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temporaryPath); } catch {}
    }
  }
}

async function readReusableBytesAsync(filePath, expected) {
  let fh;
  try {
    fh = await openAsync(filePath, 'r');
    const before = await fh.stat({ bigint: true });
    if (!isSameFile(before, expected) || before.ctimeNs !== expected.ctimeNs) return null;
    const bytes = await fh.readFile();
    const after = await fh.stat({ bigint: true });
    return isSameFile(before, after) && before.ctimeNs === after.ctimeNs &&
      BigInt(bytes.length) === after.size ? bytes : null;
  } catch {
    return null;
  } finally {
    if (fh) {
      try { await fh.close(); } catch {}
    }
  }
}

async function writeTrajectoryCacheFileAsyncOnce(filePath, data) {
  await mkdirAsync(dirname(filePath), { recursive: true });
  const previous = lastWritesByPath.get(filePath) || null;
  const bytes = previous ? await readReusableBytesAsync(filePath, previous.file) : null;
  const ranges = new WeakMap();
  const parts = [];
  let position = 0;
  function append(part) {
    const buffer = typeof part === 'string' ? Buffer.from(part) : part;
    parts.push(buffer);
    position += buffer.length;
  }

  append('{');
  let separator = '';
  for (const [id, entry] of Object.entries(data)) {
    const { steps, ...metadata } = entry;
    const header = JSON.stringify(metadata);
    append(`${separator}${JSON.stringify(id)}:${header.slice(0, -1)}${header === '{}' ? '' : ','}"steps":`);
    const range = bytes && previous.ranges.get(steps);
    const start = position;
    append(range ? bytes.subarray(range.start, range.end) : JSON.stringify(steps));
    ranges.set(steps, { start, end: position });
    append('}');
    separator = ',';
  }
  append('}');

  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const fh = await openAsync(temporaryPath, 'wx');
    try {
      const batchSize = 256;
      for (let i = 0; i < parts.length; i += batchSize) {
        const batch = parts.slice(i, i + batchSize);
        const length = batch.reduce((sum, part) => sum + part.length, 0);
        const res = await fh.writev(batch);
        if (res.bytesWritten !== length) throw new Error('Incomplete cache write');
      }
    } finally {
      await fh.close();
    }
    const written = await statAsync(temporaryPath, { bigint: true });
    await renameAsync(temporaryPath, filePath);
    renamed = true;
    const file = await statAsync(filePath, { bigint: true });
    lastWritesByPath.delete(filePath);
    if (isSameFile(written, file)) {
      if (lastWritesByPath.size >= MAX_TRACKED_CACHE_FILES) {
        const oldestPath = lastWritesByPath.keys().next().value;
        if (oldestPath !== undefined) lastWritesByPath.delete(oldestPath);
      }
      lastWritesByPath.set(filePath, { filePath, file, ranges });
    }
  } finally {
    if (!renamed) {
      try { await unlinkAsync(temporaryPath); } catch {}
    }
  }
}

/**
 * Serialized, non-blocking async variant of `writeTrajectoryCacheFile`.
 * Coalesces overlapping flush requests for the same path so the event loop never stalls on 50+ MB writes.
 */
export function writeTrajectoryCacheFileAsync(filePath, data) {
  let slot = pendingAsyncCacheWrites.get(filePath);
  if (slot) {
    slot.nextData = data;
    return slot.promise;
  }
  slot = { nextData: null, promise: null };
  slot.promise = (async () => {
    let current = data;
    let lastOk = true;
    while (true) {
      try {
        await writeTrajectoryCacheFileAsyncOnce(filePath, current);
        lastOk = true;
      } catch (err) {
        lastOk = false;
        console.error(`Failed async writing trajectory cache ${filePath}: ${err.message}`);
      }
      if (slot.nextData !== null) {
        current = slot.nextData;
        slot.nextData = null;
      } else {
        break;
      }
    }
    return lastOk;
  })().finally(() => {
    if (pendingAsyncCacheWrites.get(filePath) === slot) {
      pendingAsyncCacheWrites.delete(filePath);
    }
  });
  pendingAsyncCacheWrites.set(filePath, slot);
  return slot.promise;
}

/**
 * Non-blocking serialized atomic JSON file writer (coalescing rapid snapshot writes).
 */
export function writeJsonAtomicAsync(filePath, data, { indent = 0 } = {}) {
  let slot = pendingAsyncJsonWrites.get(filePath);
  if (slot) {
    slot.next = { data, indent };
    return slot.promise;
  }
  slot = { next: null, promise: null };
  slot.promise = (async () => {
    let cur = { data, indent };
    let lastOk = true;
    while (true) {
      const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      let renamed = false;
      try {
        await mkdirAsync(dirname(filePath), { recursive: true });
        const serialized = cur.indent > 0 ? JSON.stringify(cur.data, null, cur.indent) : JSON.stringify(cur.data);
        await writeFileAsync(tmpPath, serialized, 'utf8');
        await renameAsync(tmpPath, filePath);
        renamed = true;
        lastOk = true;
      } catch {
        lastOk = false;
        if (!renamed) {
          try { await unlinkAsync(tmpPath); } catch {}
        }
      }
      if (slot.next !== null) {
        cur = slot.next;
        slot.next = null;
      } else {
        break;
      }
    }
    return lastOk;
  })().finally(() => {
    if (pendingAsyncJsonWrites.get(filePath) === slot) {
      pendingAsyncJsonWrites.delete(filePath);
    }
  });
  pendingAsyncJsonWrites.set(filePath, slot);
  return slot.promise;
}
