// SpokeRack Layer B Integration Adapter for Nod (zero local RBAC).
// Enforces short-lived HMAC-SHA256 audience-bound Hub assertions when
// SR_NOD_ENFORCE_ASSERTION=1 and exposes GET /internal/activity for 2C.6b idle reaping.
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const ASSERTION_HEADER = 'x-spokerack-assertion';
const UNTRUSTED_HEADERS = ['x-user-id', 'x-user-role', 'x-repo-id', 'x-workspace-id', 'x-permissions'];
const replaySeen = new Map<string, number>();

export interface SpokeRackAssertionPayload {
  iss: string;
  aud: string;
  profile: string;
  user_id: string;
  role: string;
  token_scope: string;
  capabilities: string[];
  session_id: string | null;
  request_id: string;
  jti: string;
  iat: number;
  exp: number;
}

function verifyAssertion(
  token: string,
  expectedProfile: string,
  expectedTargetId: string,
  verificationKey: string,
): { ok: true; payload: SpokeRackAssertionPayload } | { ok: false; reason: string } {
  if (!verificationKey || verificationKey.length < 16) {
    return { ok: false, reason: 'missing or weak verification key' };
  }
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'sra') return { ok: false, reason: 'malformed assertion' };
  const [, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', verificationKey).update(body!).digest('base64url');
  const a = Buffer.from(sig!);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid signature' };
  }
  let payload: SpokeRackAssertionPayload;
  try {
    payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as SpokeRackAssertionPayload;
  } catch {
    return { ok: false, reason: 'invalid payload' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== 'spokerack-hub') return { ok: false, reason: 'invalid issuer' };
  if (payload.profile !== expectedProfile) return { ok: false, reason: 'profile mismatch' };
  if (payload.aud !== `${expectedProfile}:${expectedTargetId}`) return { ok: false, reason: 'audience mismatch' };
  if (typeof payload.exp !== 'number' || payload.exp <= now) return { ok: false, reason: 'assertion expired' };
  for (const [k, exp] of replaySeen) if (exp <= now) replaySeen.delete(k);
  if (replaySeen.has(payload.jti)) return { ok: false, reason: 'replayed assertion' };
  replaySeen.set(payload.jti, payload.exp);
  return { ok: true, payload };
}

export function registerSpokeRackAdapter(
  app: FastifyInstance,
  getActiveRuns: () => Promise<number> = async () => 0,
) {
  let lastActivityAt = new Date().toISOString();
  const profile = process.env.NOD_PROFILE || 'org-nod';
  const targetId = process.env.NOD_OWNER_USER_ID || 'org';
  const verificationKey = process.env.SR_CONSOLE_VERIFY_KEY || process.env.SR_NOD_VERIFY_KEY || '';
  const enforce = process.env.SR_NOD_ENFORCE_ASSERTION === '1';

  app.get('/internal/activity', async () => ({
    active_runs: Math.max(0, await getActiveRuns()),
    last_activity_at: lastActivityAt,
    profile,
    target_id: targetId,
    docker_disabled: process.env.NOD_DISABLE_DOCKER === '1',
  }));

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    for (const h of UNTRUSTED_HEADERS) delete request.headers[h];
    if (request.url === '/api/health' || request.url === '/internal/activity') return;
    if (!enforce) {
      lastActivityAt = new Date().toISOString();
      return;
    }
    const raw = request.headers[ASSERTION_HEADER];
    const token = Array.isArray(raw) ? raw[0] : raw;
    if (!token) {
      return reply.code(401).send({ error: 'missing SpokeRack assertion' });
    }
    const check = verifyAssertion(token, profile, targetId, verificationKey);
    if (!check.ok) {
      return reply.code(403).send({ error: check.reason });
    }
    lastActivityAt = new Date().toISOString();
  });
}
