/**
 * 只读会话 header 扫描（CLI 用）。
 *
 * 插件运行时直接用 DSH 的 `sessionPersistence.list()`；CLI 不在 DSH 进程里，
 * 所以自己读 `<DSH_HOME>/sessions/<escaped-cwd>/<session>/session.v*.jsonl.zstd`
 * 的第一个 Zstandard 帧。只解压 header，不读事件正文。
 *
 * @module dsh-paseo-host/headers
 */
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { join } from 'node:path';

const MAX_HEADER_BYTES = 256 * 1024;
const CONCURRENCY = 8;

function readHeaderFile(file) {
  return new Promise((resolve) => {
    let settled = false;
    let out = Buffer.alloc(0);
    let stream;
    let zstd;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { stream?.destroy(); } catch { /* 已关闭 */ }
      try { zstd?.destroy(); } catch { /* 已关闭 */ }
      resolve(value);
    };
    try {
      stream = createReadStream(file, { start: 0, end: MAX_HEADER_BYTES - 1 });
      zstd = createZstdDecompress();
    } catch {
      resolve(undefined);
      return;
    }
    stream.on('error', () => finish(undefined));
    zstd.on('error', () => finish(undefined));
    zstd.on('end', () => finish(undefined));
    zstd.on('data', (chunk) => {
      out = Buffer.concat([out, chunk]);
      const newline = out.indexOf(0x0a);
      if (newline >= 0) {
        try {
          finish(JSON.parse(out.subarray(0, newline).toString('utf8')));
        } catch {
          finish(undefined);
        }
      } else if (out.length > MAX_HEADER_BYTES) {
        finish(undefined);
      }
    });
    stream.pipe(zstd);
  });
}

function sessionLogFile(sessionDir) {
  let names;
  try {
    names = readdirSync(sessionDir);
  } catch {
    return undefined;
  }
  const candidates = names
    .filter(name => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(name))
    .map(name => ({ name, mtime: statSync(join(sessionDir, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime);
  return candidates.length === 0 ? undefined : join(sessionDir, candidates[0].name);
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 读取所有会话 header。
 * @param {string} home - DSH_HOME。
 * @returns {Promise<Array<{id:string, cwd?:string, origin?:string, createdAt?:number}>>}
 */
export async function readSessionHeaders(home) {
  const root = join(home, 'sessions');
  let projectDirs;
  try {
    projectDirs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(root, entry.name));
  } catch {
    return [];
  }

  const files = [];
  for (const projectDir of projectDirs) {
    let entries;
    try {
      entries = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = sessionLogFile(join(projectDir, entry.name));
      if (file !== undefined) files.push(file);
    }
  }

  const headers = await mapLimit(files, CONCURRENCY, readHeaderFile);
  return headers.filter(header => header !== null && typeof header === 'object' && typeof header.id === 'string');
}
