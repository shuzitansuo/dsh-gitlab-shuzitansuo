// Self-update helper: installs a GitHub tag tarball in place.
//
// The tarball may wrap the plugin in one top-level folder (GitHub archives
// always do); the directory containing package.json is the plugin root.
// Local configuration (cordis.patch.yml) and dependency/lock files are never
// overwritten.

import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const SKIP_PATHS = new Set(['cordis.patch.yml', 'package-lock.json', 'pnpm-lock.yaml']);
const MAX_ARCHIVE_BYTES = 30 * 1024 * 1024;

export function parseVersion(value) {
  const match = String(value || '').match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? [Number(match[1]) || 0, Number(match[2]) || 0, Number(match[3]) || 0] : [0, 0, 0];
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

function readString(buffer, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && buffer[end] !== 0) end += 1;
  return buffer.slice(start, end).toString('utf8');
}

function parsePax(data) {
  const fields = {};
  const text = data.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space < 0) break;
    const length = Number(text.slice(offset, space));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '');
    const equals = record.indexOf('=');
    if (equals > 0) fields[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return fields;
}

function parseTarGz(buffer) {
  let raw;
  try {
    raw = zlib.gunzipSync(buffer);
  } catch (error) {
    throw new Error('更新包不是有效的 tar.gz 文件');
  }
  const entries = [];
  let offset = 0;
  let paxPath = '';
  let gnuPath = '';
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const sizeText = readString(header, 124, 12).trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0) throw new Error('更新包 tar 头损坏');
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    if (dataStart + size > raw.length) throw new Error('更新包 tar 数据不完整');
    const data = raw.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const fields = parsePax(data);
      if (fields.path) paxPath = fields.path;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      gnuPath = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const fullName = paxPath || gnuPath || (prefix ? prefix + '/' + name : name);
    paxPath = '';
    gnuPath = '';
    if (type !== '0' && type !== '\0') continue;
    if (!fullName || fullName.endsWith('/')) continue;
    entries.push({ name: fullName, data: Buffer.from(data) });
  }
  return entries;
}

function safeEntryName(name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  if (!normalized || normalized.endsWith('/')) return '';
  if (normalized.startsWith('/') || normalized.split('/').some((part) => part === '..')) return '';
  // macOS tar stores resource forks as AppleDouble entries; GitHub archives
  // never contain them, and they would litter the checkout.
  if (normalized.split('/').some((part) => part.startsWith('._') || part === 'PaxHeader')) return '';
  return normalized;
}

export async function applyUpdateBuffer(buffer, { rootDir, currentVersion } = {}) {
  if (!rootDir) throw new Error('缺少插件目录');
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('更新包过大（超过 30MB）');
  const entries = parseTarGz(buffer);
  const pkgEntry = entries
    .filter((entry) => entry.name === 'package.json' || entry.name.endsWith('/package.json'))
    .sort((a, b) => a.name.length - b.name.length)[0];
  if (!pkgEntry) throw new Error('更新包里找不到 package.json');
  const rootPrefix = pkgEntry.name.slice(0, pkgEntry.name.length - 'package.json'.length);
  let version = '0.0.0';
  try {
    version = String(JSON.parse(pkgEntry.data.toString('utf8')).version || '0.0.0');
  } catch (error) {
    throw new Error('更新包 package.json 无法解析');
  }
  if (compareVersions(version, currentVersion) <= 0) {
    throw new Error('更新包版本不高于当前版本');
  }
  const base = path.resolve(rootDir);
  const written = [];
  for (const entry of entries) {
    if (rootPrefix && !entry.name.startsWith(rootPrefix)) continue;
    const relative = rootPrefix ? entry.name.slice(rootPrefix.length) : entry.name;
    const safe = safeEntryName(relative);
    if (!safe) continue;
    if (SKIP_PATHS.has(safe)) continue;
    if (safe.startsWith('node_modules/') || safe.startsWith('.git/') || safe.includes('/node_modules/')) continue;
    const target = path.join(base, safe);
    if (!target.startsWith(base + path.sep)) continue;
    await mkdir(path.dirname(target), { recursive: true });
    const temp = target + '.update-tmp';
    await writeFile(temp, entry.data);
    await rename(temp, target);
    written.push(safe);
  }
  if (!written.includes('package.json')) throw new Error('更新包里没有插件文件');
  return { version, files: written.length };
}
