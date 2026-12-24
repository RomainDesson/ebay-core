import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { type AppError, createLogSerializer } from '../../errors';
import type { Account } from '../../store/accountStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import type { EbayHttpRequest } from '../ebayApi';
import { createEbayClientFactory } from '../ebayClient';
import { redactEbayError } from '../ebayErrors';
import { fetchBusinessPolicies } from '.';

const NOW = 1_800_000_000_000;
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const BASE = 'https://api.sandbox.ebay.com/sell/account/v1';

const NAMES = {
  payment: 'Paiement immédiat',
  shipping: 'Expédition suivie 48h',
  returns: 'Retours 30 jours',
};

const ACCOUNT: Account = {
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'CONNECTED',
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes: [],
  createdAt: new Date(NOW),
};

type Entry = { id?: string; name?: string };

const PAYMENT: Entry = { id: '9000000001', name: NAMES.payment };
const RETURNS: Entry = { id: '9000000002', name: NAMES.returns };
const SHIPPING: Entry = { id: '9000000003', name: NAMES.shipping };

/** The three list answers of the Account API, by resource. */
const policyLists = ({
  payment = [PAYMENT],
  shipping = [SHIPPING],
  returns = [RETURNS],
}: {
  payment?: Entry[];
  shipping?: Entry[];
  returns?: Entry[];
} = {}): Record<string, unknown> => ({
  payment_policy: {
    total: payment.length,
    paymentPolicies: payment.map(({ id, name }) => ({ paymentPolicyId: id, name })),
  },
  fulfillment_policy: {
    total: shipping.length,
    fulfillmentPolicies: shipping.map(({ id, name }) => ({ fulfillmentPolicyId: id, name })),
  },
  return_policy: {
    total: returns.length,
    returnPolicies: returns.map(({ id, name }) => ({ returnPolicyId: id, name })),
  },
});

const resourceOf = (url: string) => url.slice(BASE.length + 1);

const httpError = (status: number, body: unknown) => {
  const config = {
    method: 'get',
    url: `${BASE}/payment_policy`,
    headers: new AxiosHeaders({ Authorization: 'Bearer access-token' }),
  } as InternalAxiosRequestConfig;
  const response = { status, statusText: '', headers: {}, config, data: body };
  return new AxiosError('failed', 'ERR_BAD_RESPONSE', config, {}, response);
};

/** Real client factory and policy lookup on fake stores and a fake HTTP layer answering `lists`. */
const setup = ({
  account = ACCOUNT,
  lists = policyLists(),
}: {
  account?: Account;
  lists?: Record<string, unknown>;
} = {}) => {
  const request = {
    instance: {},
    get: jest.fn(async (url: string, _config?: unknown) => ({ data: lists[resourceOf(url)] })),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  const tokenStore = {
    get: jest.fn().mockResolvedValue({
      accessToken: 'access-token',
      accessTokenExpiresAt: new Date(NOW + 60 * 60 * 1000),
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: null,
    }),
    replace: jest.fn().mockResolvedValue(true),
  };
  const accountStore = {
    get: jest.fn().mockResolvedValue(account),
    markNeedsReauth: jest.fn(),
  };
  const clients = createEbayClientFactory({
    config: EBAY_CONFIG,
    tokenStore,
    accountStore,
    request: request as unknown as EbayHttpRequest,
    now: () => NOW,
  });
  const findBusinessPolicies = (names: typeof NAMES) =>
    clients.withAccount(ACCOUNT_ID, (client) => fetchBusinessPolicies(client, names));
  return { findBusinessPolicies, request };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

const serialize = createLogSerializer([redactEbayError]);

const expectNoPolicyName = (error: AppError) => {
  const logged = JSON.stringify(serialize(error));
  for (const name of Object.values(NAMES)) expect(logged).not.toContain(name);
};

describe('business policies of an account, by type and name', () => {
  describe('lookup', () => {
    it('should return the id of each type from the three lists of the account marketplace', async () => {
      // Given
      const { findBusinessPolicies, request } = setup();

      // When
      const ids = await findBusinessPolicies(NAMES);

      // Then
      expect(ids).toEqual({
        payment: '9000000001',
        returns: '9000000002',
        shipping: '9000000003',
      });
      expect(request.get.mock.calls.map(([url]) => url).sort()).toEqual([
        `${BASE}/fulfillment_policy`,
        `${BASE}/payment_policy`,
        `${BASE}/return_policy`,
      ]);
      for (const [, config] of request.get.mock.calls) {
        expect(config).toMatchObject({
          params: { marketplace_id: 'EBAY_FR' },
          headers: { Authorization: 'Bearer access-token' },
        });
      }
    });

    it('should ask for the lists of another marketplace when the account is on it', async () => {
      // Given
      const { findBusinessPolicies, request } = setup({
        account: { ...ACCOUNT, marketplaceId: 'EBAY_DE' },
      });

      // When
      await findBusinessPolicies(NAMES);

      // Then
      expect(request.get).toHaveBeenCalledTimes(3);
      for (const [, config] of request.get.mock.calls) {
        expect(config).toMatchObject({ params: { marketplace_id: 'EBAY_DE' } });
      }
    });

    it('should find a name with special characters, without putting it in the URL', async () => {
      // Given
      const name = 'Retours 30 j & échange : 50 % / #1 ? "à l\'unité"';
      const { findBusinessPolicies, request } = setup({
        lists: policyLists({ returns: [RETURNS, { id: '9000000009', name }] }),
      });

      // When
      const ids = await findBusinessPolicies({ ...NAMES, returns: name });

      // Then
      expect(ids.returns).toBe('9000000009');
      for (const [url, config] of request.get.mock.calls) {
        expect(url).not.toContain('Retours');
        expect((config as { params: unknown }).params).toEqual({ marketplace_id: 'EBAY_FR' });
      }
    });

    it.each([
      ['another case', 'expédition suivie 48h'],
      ['a trailing space', 'Expédition suivie 48h '],
      ['a doubled space', 'Expédition  suivie 48h'],
      ['no accent', 'Expedition suivie 48h'],
    ])('should refuse a policy eBay names with %s', async (_label, name) => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: policyLists({ shipping: [{ id: '9000000003', name }] }),
      });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('BUSINESS_POLICY_NOT_FOUND');
      expect(error.details).toEqual({ missing: [{ type: 'SHIPPING', name: NAMES.shipping }] });
      expect(error.message).toBe(
        'No SHIPPING business policy named "Expédition suivie 48h" on the target account',
      );
    });

    it('should not take a policy of the same name in another type', async () => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: policyLists({
          payment: [PAYMENT, { id: '9000000008', name: NAMES.shipping }],
          shipping: [],
        }),
      });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('BUSINESS_POLICY_NOT_FOUND');
      expect(error.details).toEqual({ missing: [{ type: 'SHIPPING', name: NAMES.shipping }] });
    });

    it('should name every missing policy when the account has none', async () => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: policyLists({ payment: [], shipping: [], returns: [] }),
      });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('BUSINESS_POLICY_NOT_FOUND');
      const { missing } = error.details as { missing: unknown[] };
      expect(missing).toHaveLength(3);
      expect(missing).toEqual(
        expect.arrayContaining([
          { type: 'PAYMENT', name: NAMES.payment },
          { type: 'SHIPPING', name: NAMES.shipping },
          { type: 'RETURN', name: NAMES.returns },
        ]),
      );
      for (const name of Object.values(NAMES)) expect(error.message).toContain(name);
    });
  });

  describe('list total', () => {
    it.each([
      ['holds the wanted policy', NAMES.shipping],
      ['does not hold it', 'Livraison économique'],
    ])('should answer EBAY_API_ERROR when a list short of its total %s', async (_label, name) => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: {
          ...policyLists(),
          fulfillment_policy: {
            total: 2,
            fulfillmentPolicies: [{ fulfillmentPolicyId: '9000000003', name }],
          },
        },
      });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expectNoPolicyName(error);
    });

    it('should find a policy listed under a total of 0', async () => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: {
          ...policyLists(),
          payment_policy: {
            total: 0,
            paymentPolicies: [{ paymentPolicyId: '9000000001', name: NAMES.payment }],
          },
        },
      });

      // When
      const ids = await findBusinessPolicies(NAMES);

      // Then
      expect(ids.payment).toBe('9000000001');
    });

    it('should name the policy as missing for a total of 0 without any list', async () => {
      // Given
      const { findBusinessPolicies } = setup({
        lists: { ...policyLists(), fulfillment_policy: { total: 0 } },
      });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('BUSINESS_POLICY_NOT_FOUND');
      expect(error.details).toEqual({ missing: [{ type: 'SHIPPING', name: NAMES.shipping }] });
    });
  });

  describe('invalid eBay answers', () => {
    const nameless = { id: '9000000007' };

    it.each([
      ['a payment policy without id', policyLists({ payment: [{ name: NAMES.payment }] })],
      ['a payment policy without name', policyLists({ payment: [PAYMENT, nameless] })],
      [
        'a list that is not an array',
        { ...policyLists(), payment_policy: { total: 1, paymentPolicies: 'unexpected' } },
      ],
      ['an empty body', { ...policyLists(), payment_policy: '' }],
    ])('should answer EBAY_API_ERROR for %s, logging no policy name', async (_label, lists) => {
      // Given
      const { findBusinessPolicies } = setup({ lists });

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expectNoPolicyName(error);
    });
  });

  describe('eBay errors', () => {
    it('should translate an eBay 429 into EBAY_RATE_LIMIT, logging no policy name', async () => {
      // Given
      const { findBusinessPolicies, request } = setup();
      request.get.mockRejectedValue(
        httpError(429, { errors: [{ errorId: 1, message: Object.values(NAMES).join() }] }),
      );

      // When
      const error = await rejectionOf(findBusinessPolicies(NAMES));

      // Then
      expect(error.code).toBe('EBAY_RATE_LIMIT');
      expectNoPolicyName(error);
    });
  });
});
