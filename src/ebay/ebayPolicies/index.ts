import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse, required } from '../ebayApi';

/** One value per type of business policy: names in, ids out. */
export type BusinessPolicies = { payment: string; shipping: string; returns: string };

type Policy = { id: string; name: string };

/** Checks a whole list answer: unreadable or incomplete, it never passes for a missing policy. */
const parsePolicies = (data: unknown, listKey: string, idKey: string): Policy[] => {
  const answer: Record<string, unknown> = Object(data);
  const { total } = answer;
  const list = answer[listKey] ?? (total === 0 ? [] : undefined);
  if (!Array.isArray(list)) throw invalidResponse(`no ${listKey}`);
  if (typeof total === 'number' && total > list.length) {
    throw invalidResponse(`incomplete ${listKey}`);
  }
  return list.map((entry) => ({
    id: required(entry[idKey], idKey),
    name: required(entry.name, `name in ${listKey}`),
  }));
};

/**
 * Ids of the seller's business policies with exactly these names (Account API lists, on the
 * account's marketplace). BUSINESS_POLICY_NOT_FOUND names every missing one: never a substitute.
 */
export async function fetchBusinessPolicies(
  client: EbayApiClient,
  names: BusinessPolicies,
): Promise<BusinessPolicies> {
  const marketplaceId = client.config.marketplaceId as string;
  const { account } = client.sell;
  const [payments, shippings, returns] = await Promise.all([
    account.getPaymentPolicies(marketplaceId),
    account.getFulfillmentPolicies(marketplaceId),
    account.getReturnPolicies(marketplaceId),
  ]);

  const missing: Array<{ type: string; name: string }> = [];
  const idOf = (type: string, name: string, policies: Policy[]): string => {
    const policy = policies.find((candidate) => candidate.name === name);
    if (policy) return policy.id;
    missing.push({ type, name });
    return '';
  };
  const ids = {
    payment: idOf(
      'PAYMENT',
      names.payment,
      parsePolicies(payments, 'paymentPolicies', 'paymentPolicyId'),
    ),
    shipping: idOf(
      'SHIPPING',
      names.shipping,
      parsePolicies(shippings, 'fulfillmentPolicies', 'fulfillmentPolicyId'),
    ),
    returns: idOf(
      'RETURN',
      names.returns,
      parsePolicies(returns, 'returnPolicies', 'returnPolicyId'),
    ),
  };
  if (missing.length > 0) {
    const wanted = missing.map(({ type, name }) => `${type} business policy named "${name}"`);
    throw new AppError(
      'BUSINESS_POLICY_NOT_FOUND',
      `No ${wanted.join(', no ')} on the target account`,
      { details: { missing } },
    );
  }
  return ids;
}
