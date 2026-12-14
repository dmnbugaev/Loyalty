import { blockedOutboundRequests } from './helpers.js';

describe('Hermetic e2e harness', () => {
  it('refuses outbound HTTP before it can reach a live integration', async () => {
    await expect(
      fetch('https://api.moysklad.ru/api/remap/1.2/entity/webhook'),
    ).rejects.toThrow('E2E network guard: refused outbound GET');
    expect(blockedOutboundRequests()).toEqual([
      {
        method: 'GET',
        url: 'https://api.moysklad.ru/api/remap/1.2/entity/webhook',
      },
    ]);
  });
});
