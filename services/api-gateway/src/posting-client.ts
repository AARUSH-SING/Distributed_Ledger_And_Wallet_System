export class PostingClient {
  constructor(private baseUrl: string) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new PostingError(res.status, data.error ?? 'posting engine error');
    }
    return data as T;
  }

  createAccount(body: unknown) {
    return this.request('POST', '/v1/accounts', body);
  }

  listAccounts(tenantId: string, ownerId?: string) {
    const params = new URLSearchParams({ tenant_id: tenantId });
    if (ownerId) params.set('owner_id', ownerId);
    return this.request('GET', `/v1/accounts?${params}`);
  }

  getBalance(accountId: string) {
    return this.request('GET', `/v1/accounts/${accountId}/balance`);
  }

  getStatement(accountId: string) {
    return this.request('GET', `/v1/accounts/${accountId}/statement`);
  }

  transfer(body: unknown) {
    return this.request('POST', '/v1/transfers', body);
  }

  placeHold(body: unknown) {
    return this.request('POST', '/v1/holds', body);
  }

  releaseHold(holdId: string, body: unknown) {
    return this.request('POST', `/v1/holds/${holdId}/release`, body);
  }

  captureHold(holdId: string, body: unknown) {
    return this.request('POST', `/v1/holds/${holdId}/capture`, body);
  }

  reverse(body: unknown) {
    return this.request('POST', '/v1/reversals', body);
  }

  post(body: unknown) {
    return this.request('POST', '/v1/post', body);
  }

  integrity(tenantId: string) {
    return this.request('GET', `/v1/integrity?tenant_id=${tenantId}`);
  }
}

export class PostingError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'PostingError';
  }
}
