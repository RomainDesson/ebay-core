import { AppError } from '../../errors';
import type { EbayApiClient } from '../ebayApi';
import { ebayStatusOf } from '../ebayErrors';

const SANDBOX_URL = 'https://api.sandbox.ebay.com/commerce/message/v1/send_message';
const PRODUCTION_URL = 'https://api.ebay.com/commerce/message/v1/send_message';
const TIMEOUT_MS = 30_000;

/** eBay answered and refused the message itself; any other failure leaves the delivery unknown. */
const REFUSED_STATUSES = new Set<number | undefined>([400, 403, 404, 422]);

/** Only a numeric errorId: eBay's messages come from its response body. */
const refusalDetails = (error: unknown): { ebayErrorCode: number } | undefined => {
  const errors: unknown = Object(Object(Object(error).response).data).errors;
  const errorId = String(Object([errors].flat()[0]).errorId);
  return /^\d{1,9}$/.test(errorId) ? { ebayErrorCode: Number(errorId) } : undefined;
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
 * failure would hide that the message may have left.
 */
export async function sendBuyerMessage(
  client: EbayApiClient,
  username: string,
  text: string,
): Promise<void> {
  const body = { otherPartyUsername: username, messageText: text };
  const headers = {
    Authorization: `Bearer ${client.OAuth2.getUserAccessToken()}`,
    'Content-Type': 'application/json',
  };
  try {
    // Not client.commerce.message.sendMessage: it takes no timeout.
    await client.req.post(client.config.sandbox ? SANDBOX_URL : PRODUCTION_URL, body, {
      headers,
      timeout: TIMEOUT_MS,
      maxRedirects: 0,
    });
  } catch (error) {
    throw sendFailure(error);
  }
}
