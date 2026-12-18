import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sendFetchRequest, setCreatePolicy } from '@/utils';

const HEADER = 'Fileglancer-Create-Policy';

function sentHeaders(): Record<string, string> {
  const init = vi.mocked(fetch).mock.lastCall?.[1];
  return init?.headers as Record<string, string>;
}

describe('sendFetchRequest create policy header', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 }))
    );
  });

  afterEach(() => {
    setCreatePolicy(null);
    vi.unstubAllGlobals();
  });

  it('sends no header by default', async () => {
    await sendFetchRequest('/api/files/x?subpath=d', 'POST', {
      type: 'directory'
    });
    expect(sentHeaders()).not.toHaveProperty(HEADER);
  });

  it('sends the header once a policy is set', async () => {
    setCreatePolicy('group-writable');
    await sendFetchRequest('/api/files/x?subpath=d', 'POST', {
      type: 'directory'
    });
    expect(sentHeaders()[HEADER]).toBe('group-writable');
  });

  it('stops sending the header when the policy is cleared', async () => {
    setCreatePolicy('group-writable');
    setCreatePolicy(null);
    await sendFetchRequest('/api/files/x?subpath=d', 'POST', {
      type: 'directory'
    });
    expect(sentHeaders()).not.toHaveProperty(HEADER);
  });
});
