import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ToolIndexState {
  version: 1;
  hashes: Record<string, string>;
  vectors?: Record<string, number[]>;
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
        vectors: raw.vectors && typeof raw.vectors === 'object' ? raw.vectors : {},
        alerts: Array.isArray(raw.alerts) ? raw.alerts.map(String) : [],
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    }
  } catch {
    // Missing or unreadable cache starts fresh.
  }
  return { version: 1, hashes: {}, vectors: {}, alerts: [], updatedAt: '' };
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

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/** HGA-inspired dual-channel (intent + body) score fusion with noise floor. */
export function fusedSimilarity(
  simIntent: number | null,
  simBody: number | null,
  alpha = 0.65,
  noiseFloor = 0.25,
): number {
  const si = simIntent !== null && simIntent >= noiseFloor ? simIntent : null;
  const sb = simBody !== null && simBody >= noiseFloor ? simBody : null;
  const wi = si !== null ? alpha : 0;
  const wb = sb !== null ? 1 - alpha : 0;
  const denom = wi + wb;
  return denom > 0 ? (wi * (si ?? 0) + wb * (sb ?? 0)) / denom : 0;
}
