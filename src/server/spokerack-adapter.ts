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

  // Username/password sign-in backed by SpokeRack Hub (no passwords stored in Nod).
  app.post('/api/auth/spokerack-login', async (request: FastifyRequest, reply: FastifyReply) => {
    const hubUrl = (process.env.SR_HUB_URL || '').replace(/\/$/, '');
    if (!hubUrl) {
      return reply.code(503).send({ error: 'SR_HUB_URL is not configured for SpokeRack login' });
    }
    const body = (request.body || {}) as { username?: string; password?: string };
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) {
      return reply.code(400).send({ error: 'username and password are required' });
    }
    try {
      const res = await fetch(`${hubUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; user?: { id?: string; username?: string; role?: string } };
      if (!res.ok) {
        return reply.code(res.status === 429 ? 429 : 401).send({ error: data.error || 'invalid username or password' });
      }
      const role = String(data.user?.role || '').toLowerCase();
      if (profile === 'org-nod' && role !== 'admin') {
        return reply.code(403).send({ error: 'Org Workflow Engine (Nod) requires administrator role' });
      }
      if (process.env.NOD_AUTH_TOKEN) {
        const port = process.env.PORT || '4310';
        const trustedProxies = (process.env.SR_TRUSTED_PROXIES || '127.0.0.1,::1').split(',').map((s) => s.trim()).filter(Boolean);
        const peer = String(request.socket?.remoteAddress || '').replace(/^::ffff:/, '');
        const isTrustedProxy = trustedProxies.includes(peer);
        const socketEncrypted = Boolean((request.socket as { encrypted?: boolean } | undefined)?.encrypted);
        const protoHdr = String(request.headers['x-forwarded-proto'] || '').split(',')[0]!.trim().toLowerCase();
        const isHttps = socketEncrypted || (isTrustedProxy && protoHdr === 'https');
        reply.header(
          'Set-Cookie',
          `nod-access-${port}=${encodeURIComponent(process.env.NOD_AUTH_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isHttps ? '; Secure' : ''}`,
        );
      }
      lastActivityAt = new Date().toISOString();
      return reply.code(200).send({ ok: true, user: { username: data.user?.username || username, role } });
    } catch {
      return reply.code(502).send({ error: 'unable to reach SpokeRack Hub for sign-in' });
    }
  });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    for (const h of UNTRUSTED_HEADERS) delete request.headers[h];
    if (
      request.url === '/api/health' ||
      request.url === '/internal/activity' ||
      request.url === '/api/auth/spokerack-login'
    ) return;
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
