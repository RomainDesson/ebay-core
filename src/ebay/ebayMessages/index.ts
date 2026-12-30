import { AppError } from '../../errors';
import type { EbayApiClient } from '../ebayApi';
import { ebayStatusOf } from '../ebayErrors';

const SANDBOX_URL = 'https://api.sandbox.ebay.com/commerce/message/v1/send_message';
const PRODUCTION_URL = 'https://api.ebay.com/commerce/message/v1/send_message';
const TIMEOUT_MS = 30_000;
/** Past this age, the client may have stopped waiting: a late message would surprise it. */
const MAX_REQUEST_AGE_MS = 20_000;

/** eBay answered and refused the message itself; any other failure leaves the delivery unknown. */
const REFUSED_STATUSES = new Set<number | undefined>([400, 403, 404, 422]);

/** Only a numeric errorId: eBay's messages come from its response body. */
const refusalDetails = (error: unknown): { ebayErrorCode: number } | undefined => {
  const errors: unknown = Object(Object(Object(error).response).data).errors;
  const errorId: unknown = Object([errors].flat()[0]).errorId;
  // Type first: String() throws on some objects.
  const isCode =
    (typeof errorId === 'number' || typeof errorId === 'string') &&
    /^\d{1,9}$/.test(String(errorId));
  return isCode ? { ebayErrorCode: Number(errorId) } : undefined;
};

const sendFailure = (error: unknown): AppError =>
  REFUSED_STATUSES.has(ebayStatusOf(error))
    ? new AppError('EBAY_REQUEST_REJECTED', 'eBay rejected the message', {
        cause: error,
        details: refusalDetails(error),
      })
    : new AppError(
        'MESSAGE_DELIVERY_UNKNOWN',
        'The message may have been sent: check on eBay before sending it again',
        { cause: error },
      );

/**
 * Sends one message (Message API sendMessage), one attempt. Any 2xx is a success, whatever its
 * body. Errors are translated here, not by withAccount: a 401 must not start a refresh, whose own
 * failure would hide that the message may have left. `startedAt` (performance.now()) is when the
 * gateway began the request: too old, nothing is sent (EBAY_API_ERROR).
 */
export async function sendBuyerMessage(
  client: EbayApiClient,
  username: string,
  text: string,
  startedAt: number,
): Promise<void> {
  const body = { otherPartyUsername: username, messageText: text };
  const headers = {
    Authorization: `Bearer ${client.OAuth2.getUserAccessToken()}`,
    'Content-Type': 'application/json',
  };
  if (performance.now() - startedAt >= MAX_REQUEST_AGE_MS) {
    throw new AppError('EBAY_API_ERROR', 'eBay was too slow: the message was not sent');
  }
  try {
    // Not client.commerce.message.sendMessage: it takes no timeout.
    await client.req.post(client.config.sandbox ? SANDBOX_URL : PRODUCTION_URL, body, {
      headers,
      timeout: TIMEOUT_MS,
      // `timeout` only bounds inactivity: this bounds the whole send.
      signal: AbortSignal.timeout(TIMEOUT_MS),
      maxRedirects: 0,
    });
  } catch (error) {
    throw sendFailure(error);
  }
}
