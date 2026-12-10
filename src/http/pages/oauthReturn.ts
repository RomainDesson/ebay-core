/** Where the OAuth callback sends the seller's browser back: read from the verified state only. */
export type OAuthReturnTarget = { accountId: string; returnUrl: string };

export type OAuthReturnOutcome = { result: 'connected' } | { result: 'error'; code: string };

/** Marks a callback response whose outcome must be a 303 to the client's return URL. */
export const OAUTH_RETURN = 'oauthReturn';

/** Return URL + accountId, result and (on error) code; never a message, details or token. */
export const oauthReturnLocation = (
  { accountId, returnUrl }: OAuthReturnTarget,
  outcome: OAuthReturnOutcome,
): string => {
  const url = new URL(returnUrl);
  url.searchParams.set('accountId', accountId);
  url.searchParams.set('result', outcome.result);
  if (outcome.result === 'error') url.searchParams.set('code', outcome.code);
  return url.href;
};
