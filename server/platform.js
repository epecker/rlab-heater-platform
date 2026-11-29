'use strict';
// Client for the Laboratorios Remotos API (swagger 1.0.19), limited to the
// endpoints the integration document marks as necessary.

class PlatformError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'PlatformError';
    this.status = status; // HTTP status, or 0 when the platform could not be reached
    this.body = body;
  }
}

function createPlatform({ apiUrl, timeoutMs = 10000, fetchImpl = fetch }) {
  const base = apiUrl.replace(/\/+$/, '');

  async function call(method, path, { token, body, query } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(url, {
        method, headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new PlatformError(0, `Could not reach the platform (${e.cause?.code || e.name})`);
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || data.msg)) || (typeof data === 'string' ? data.slice(0, 200) : '');
      throw new PlatformError(res.status, msg || `HTTP ${res.status}`, data);
    }
    return data;
  }

  return {
    // 3.1 — { access_token, refresh_token, user_info }
    login: (email, password) => call('POST', '/auth/login', { body: { email, password } }),
    // 3.2 — the refresh token goes in the Authorization header
    refresh: (refreshToken) => call('POST', '/auth/refresh_token', { token: refreshToken }),
    // 4.1 — owner of a regular token
    me: (token) => call('GET', '/users/me', { token }),
    // 4.2 — user and shift behind an experience token; 403 means outside the shift window
    shiftInfo: (token) => call('GET', '/experiences/shift/info', { token }),
    // 5.3 — paginated { data, pagination }
    shifts: (token, query) => call('GET', '/shifts', { token, query }),
    // 5.1 — paginated { data, pagination }
    experiences: (token, query) => call('GET', '/experiences', { token, query }),
    // 6.3 — needs a token with write permission (service account)
    patchAssignment: (token, assignmentId, body) =>
      call('PATCH', `/assignments/${encodeURIComponent(assignmentId)}`, { token, body }),
    version: () => call('GET', '/auth/version'),
  };
}

// Section 7: write operations go through a service account whose token is
// cached in memory, never sent to the browser, and renewed once on a 401.
function createServiceAccount(platform, { email, password }) {
  let token = null;
  let pendingLogin = null;
  const configured = Boolean(email && password);

  async function getToken(force) {
    if (token && !force) return token;
    if (!pendingLogin) {
      pendingLogin = platform.login(email, password)
        .then((r) => { token = r.access_token; return token; })
        .finally(() => { pendingLogin = null; });
    }
    return pendingLogin;
  }

  async function write(fn) {
    if (!configured) throw new PlatformError(0, 'Service account is not configured');
    let t = await getToken(false);
    try {
      return await fn(t);
    } catch (e) {
      if (e.status !== 401) throw e;
      t = await getToken(true);
      return fn(t);
    }
  }

  return {
    configured,
    markAttendance: (assignmentId, grade) => {
      const body = { shift_attendance: true };
      if (grade != null) body.grade = grade;
      return write((t) => platform.patchAssignment(t, assignmentId, body));
    },
  };
}

module.exports = { createPlatform, createServiceAccount, PlatformError };
