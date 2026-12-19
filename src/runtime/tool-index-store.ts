import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ToolIndexState {
  version: 1;
  hashes: Record<string, string>;
  alerts: string[];
  updatedAt: string;
}

const DEFAULT_PATH = path.join(
  process.env.NOD_DATA_ROOT || '/var/lib/nod',
  'tool-index-hashes.json',
);

export function hashContent(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function loadToolIndex(filePath = DEFAULT_PATH): ToolIndexState {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ToolIndexState>;
    if (raw && typeof raw === 'object' && raw.hashes && typeof raw.hashes === 'object') {
      return {
        version: 1,
        hashes: raw.hashes,
        alerts: Array.isArray(raw.alerts) ? raw.alerts.map(String) : [],
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    }
  } catch {
    // Missing or unreadable cache starts fresh.
  }
  return { version: 1, hashes: {}, alerts: [], updatedAt: '' };
}

export function saveToolIndex(state: ToolIndexState, filePath = DEFAULT_PATH): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
    renameSync(tmp, filePath);
  } catch {
    // Best-effort cache persistence; never break a live turn.
  }
}
