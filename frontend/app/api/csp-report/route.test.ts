import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from './route';

function makeRequest(body: unknown, raw = false): Request {
  const payload = raw ? (body as string) : JSON.stringify(body);
  return new Request('http://localhost/api/csp-report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
}

describe('POST /api/csp-report', () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('forwards a valid csp-report payload to the backend and returns 204', async () => {
    const report = {
      'csp-report': {
        'document-uri': 'https://example.com/page',
        'violated-directive': 'script-src',
        'effective-directive': 'script-src',
        'original-policy': "default-src 'self'; script-src 'self'",
        'blocked-uri': 'https://evil.example.com/script.js',
        'source-file': 'https://example.com/app.js',
        'line-number': 42,
        'column-number': 7,
        'status-code': 200,
      },
    };

    const res = await POST(makeRequest(report));

    expect(res.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/admin');
    expect(init?.method).toBe('POST');
    const forwarded = JSON.parse(String(init?.body));
    expect(forwarded).toBeTruthy();
  });

  it('returns 400 for a malformed/unparseable payload', async () => {
    const res = await POST(makeRequest('{not valid json', true));

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 400 when the payload is missing the csp-report field', async () => {
    const res = await POST(makeRequest({ something: 'else' }));

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('handles a valid Reporting API array payload', async () => {
    const reports = [
      {
        type: 'csp-violation',
        age: 100,
        url: 'https://example.com/page',
        user_agent: 'test-agent',
        body: {
          documentURL: 'https://example.com/page',
          referrer: '',
          blockedURL: 'https://evil.example.com/script.js',
          effectiveDirective: 'script-src',
          originalPolicy: "default-src 'self'; script-src 'self'",
          sourceFile: 'https://example.com/app.js',
          lineNumber: 42,
          columnNumber: 7,
          statusCode: 200,
        },
      },
    ];

    const res = await POST(makeRequest(reports));

    expect(res.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/admin');
    expect(init?.method).toBe('POST');
  });

  it('returns 400 for an empty array payload', async () => {
    const res = await POST(makeRequest([]));

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 500 when the backend persistence call fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    const report = {
      'csp-report': {
        'document-uri': 'https://example.com/page',
        'violated-directive': 'script-src',
        'blocked-uri': 'https://evil.example.com/script.js',
      },
    };

    const res = await POST(makeRequest(report));

    expect(res.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});