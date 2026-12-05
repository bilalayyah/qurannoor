interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

interface Env {
  PUSH_KV?: KVNamespaceLike;
}

interface SubscriptionPayload {
  endpoint?: string;
  expirationTime?: number | null;
  keys?: {
    p256dh?: string;
    auth?: string;
  };
  subscription?: {
    endpoint?: string;
    expirationTime?: number | null;
    keys?: {
      p256dh?: string;
      auth?: string;
    };
  };
}

interface StoredSubscription {
  endpoint?: string;
  expirationTime?: number | null;
  keys?: { p256dh?: string; auth?: string };
  createdAt?: string;
}

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

// M-10: best-effort per-IP rate limiting via KV (fail-open: a KV error or a
// missing CF-Connecting-IP skips limiting rather than breaking subscribe).
// The IP is SHA-256 hashed before storage; no raw IP is written to KV.
// Legitimate clients subscribe once per device; 10/hour/IP is generous.
// The primary protection should still be a Cloudflare dashboard rate-limit
// rule on /api/push/* (see report).
async function hashString(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

async function checkPushRateLimit(
  kv: KVNamespaceLike,
  request: Request,
  action: string,
  limit: number,
  windowSeconds: number
): Promise<boolean> {
  try {
    const ip = request.headers.get('CF-Connecting-IP');
    if (!ip) return true;
    const windowId = Math.floor(Date.now() / (windowSeconds * 1000));
    const key = `rl:push:${action}:${await hashString(ip)}:${windowId}`;
    const raw = await kv.get(key);
    const count = raw ? parseInt(raw, 10) || 0 : 0;
    if (count >= limit) return false;
    await kv.put(key, String(count + 1), { expirationTtl: windowSeconds + 60 });
    return true;
  } catch (e) {
    console.error('Push rate-limit check failed (failing open)', e);
    return true;
  }
}

async function hashEndpoint(endpoint: string): Promise<string> {
  const bytes = new TextEncoder().encode(endpoint);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export const onRequestPost = async (context: {
  request: Request;
  env: Env;
}): Promise<Response> => {
  const { request, env } = context;

  if (!env.PUSH_KV) {
    return new Response(
      JSON.stringify({
        ok: false,
        preview: true,
        error: 'Push backend not connected in preview.',
      }),
      { status: 503, headers: JSON_HEADERS }
    );
  }

  // M-10: size cap — a subscription (endpoint + keys) is a few hundred bytes.
  // Read as text first so an oversized body is rejected before JSON parsing.
  // Validation runs before any KV access, so invalid requests cost zero
  // KV operations (the old code also rate-limited before parsing, burning
  // a KV put on every malformed request).
  let body: SubscriptionPayload;
  try {
    const text = await request.text();
    if (text.length > 4096) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Request body too large.' }),
        { status: 413, headers: JSON_HEADERS }
      );
    }
    body = JSON.parse(text) as SubscriptionPayload;
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid JSON request body.' }),
      { status: 400, headers: JSON_HEADERS }
    );
  }

  const rawSub = body.subscription || body;
  const endpoint = typeof rawSub?.endpoint === 'string' ? rawSub.endpoint.trim() : '';
  const p256dh = typeof rawSub?.keys?.p256dh === 'string' ? rawSub.keys.p256dh.trim() : '';
  const auth = typeof rawSub?.keys?.auth === 'string' ? rawSub.keys.auth.trim() : '';

  if (!endpoint || !p256dh || !auth) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'Push subscription must include endpoint and keys (p256dh, auth).',
      }),
      { status: 400, headers: JSON_HEADERS }
    );
  }

  // L-9 (re-audit): https: ONLY — an http: endpoint would let the push
  // payload travel unencrypted to the push service.
  try {
    const parsedUrl = new URL(endpoint);
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Unsupported endpoint protocol');
    }
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: 'Push subscription endpoint must use https.' }),
      { status: 400, headers: JSON_HEADERS }
    );
  }

  // M-5 (remaining-issues 2026-12-05): DEDUP BEFORE any KV write.
  // The old code rate-limited first (1 KV put for the counter) and then
  // unconditionally rewrote the subscription record (a 2nd KV put) on
  // EVERY subscribe — including repeats of an identical subscription.
  // With the free tier's 1,000 KV writes/day shared by this namespace,
  // repeated subscribes burned quota for zero benefit.
  //
  // New order, cheapest first (KV reads are 100x the free daily budget
  // of writes, so a GET-first dedup is the right trade):
  //   1. Validate the body + https endpoint (no KV at all).
  //   2. GET the stored record; if endpoint + keys + expirationTime are
  //      identical, return 200 { duplicate: true } with ZERO KV puts —
  //      not even the rate-limit counter. A duplicate is a no-op, and
  //      rate-limiting a no-op only burns the quota it is meant to protect.
  //      (Abuse note: a duplicate flood costs KV GETs only, and only for
  //      an endpoint the caller already knows; the 100k/day free read
  //      budget absorbs it. New/changed subscriptions are still limited.)
  //   3. Only for a NEW or CHANGED subscription: rate-limit (10/hour/IP,
  //      fail-open) and then write the record once.
  // createdAt is preserved across re-subscribes; updatedAt moves only
  // when the record actually changes.
  try {
    const id = await hashEndpoint(endpoint);
    const kvKey = `sub:${id}`;
    const existingRaw = await env.PUSH_KV.get(kvKey);
    let existing: StoredSubscription | null = null;
    if (existingRaw) {
      try {
        existing = JSON.parse(existingRaw) as StoredSubscription;
      } catch {
        // Corrupt stored record: treat as absent and rewrite below.
        existing = null;
      }
    }

    const nextExpirationTime =
      typeof rawSub.expirationTime === 'number' ? rawSub.expirationTime : null;

    if (
      existing &&
      existing.endpoint === endpoint &&
      existing.keys?.p256dh === p256dh &&
      existing.keys?.auth === auth &&
      (existing.expirationTime ?? null) === nextExpirationTime
    ) {
      return new Response(JSON.stringify({ ok: true, id, duplicate: true }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }

    // New or changed subscription: rate-limit before the write.
    if (!(await checkPushRateLimit(env.PUSH_KV, request, 'subscribe', 10, 3600))) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Too many subscription attempts. Please try again later.' }),
        { status: 429, headers: JSON_HEADERS }
      );
    }

    const now = new Date().toISOString();

    const record = {
      endpoint,
      expirationTime: nextExpirationTime,
      keys: { p256dh, auth },
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    await env.PUSH_KV.put(kvKey, JSON.stringify(record));

    return new Response(
      JSON.stringify({ ok: true, id, duplicate: false }),
      { status: 200, headers: JSON_HEADERS }
    );
  } catch (err) {
    // L-9 (re-audit): log the detail server-side only; the client gets a
    // generic message.
    console.error('Failed to store push subscription', err);
    return new Response(
      JSON.stringify({ ok: false, error: 'Failed to store push subscription.' }),
      { status: 500, headers: JSON_HEADERS }
    );
  }
};
