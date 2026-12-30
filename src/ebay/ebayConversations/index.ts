import type { Conversation, ConversationDetails } from '../../contract';
import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse, isoDate, optionalString, required } from '../ebayApi';
import { ebayStatusOf, hasEbayErrorId } from '../ebayErrors';
import { asArray, count } from '../ebayListings';

/** Already validated (orderService schemas): `since` is an ISO 8601 date in the past. */
export type ConversationQuery = { page: number; pageSize: number; since?: string };

type EbayMessage = {
  messageId?: string;
  messageBody?: string;
  senderUsername?: string;
  recipientUsername?: string;
  createdDate?: string;
  messageMedia?: { mediaType?: string; mediaUrl?: string }[];
};

type GetConversationsResponse = {
  total?: number;
  conversations?: {
    conversationId?: string;
    referenceId?: string;
    referenceType?: string;
    latestMessage?: EbayMessage;
  }[];
};

type GetConversationResponse = {
  total?: number;
  conversationType?: string;
  messages?: EbayMessage[];
};

type Message = ConversationDetails['messages'][number];
type Attachment = Message['attachments'][number];

/** Messages between members only: those of eBay itself are never read. */
const FROM_MEMBERS = 'FROM_MEMBERS';
/** eBay's maximum page of messages. */
const MESSAGES_PER_CALL = 50;
const MAX_MESSAGES = 500;
const EXCERPT_LENGTH = 200;

/** eBay's errorId for a conversation id it refuses (HTTP 400). */
const INVALID_CONVERSATION_ID = '355007';

// The sender chooses the URL: exact host only, no port nor credentials, printable ASCII without "\".
const EBAY_PHOTO_URL = /^https:\/\/i\.ebayimg\.com\/[!-[\]-~]*$/;

const ATTACHMENT_TYPES: ReadonlyMap<string | undefined, Attachment['type']> = new Map(
  (['IMAGE', 'PDF', 'DOC', 'TXT'] as const).map((type) => [type, type]),
);

const conversationNotFound = () => new AppError('NOT_FOUND', 'Conversation not found');

/**
 * Whether `username` sent the message, and the other member; null when it is on neither side.
 * Case ignored: eBay usernames are not case-sensitive.
 */
const sideOf = (
  message: EbayMessage,
  username: string,
): { isSender: boolean; other: string } | null => {
  const sender = required(message.senderUsername, 'message sender');
  const recipient = required(message.recipientUsername, 'message recipient');
  const name = username.toLowerCase();
  if (sender.toLowerCase() === name) return { isSender: true, other: recipient };
  if (recipient.toLowerCase() === name) return { isSender: false, other: sender };
  return null;
};

const textOf = (message: EbayMessage): string => message.messageBody ?? '';

/** By code point: an emoji is never cut in half. */
const excerptOf = (message: EbayMessage): string =>
  [...textOf(message)].slice(0, EXCERPT_LENGTH).join('');

const attachmentsOf = (message: EbayMessage): Attachment[] =>
  asArray(message.messageMedia).map(({ mediaType, mediaUrl }) => {
    const type = ATTACHMENT_TYPES.get(mediaType) ?? 'OTHER';
    const url = optionalString(mediaUrl);
    return { type, url: type === 'IMAGE' && url && EBAY_PHOTO_URL.test(url) ? url : null };
  });

/**
 * One page of the account's conversations with members (Message API getConversations). One whose
 * last message lacks the seller's current username (written before a rename) is left out: its
 * author cannot be told. `total` stays eBay's, so a page may hold fewer items than `pageSize`.
 */
export async function fetchConversations(
  client: EbayApiClient,
  { page, pageSize, since }: ConversationQuery,
  sellerUsername: () => Promise<string>,
): Promise<{ items: Conversation[]; total: number }> {
  // Errors go up raw: withAccount translates them.
  const data: GetConversationsResponse = await client.commerce.message.getConversations({
    conversationType: FROM_MEMBERS,
    limit: pageSize,
    offset: (page - 1) * pageSize,
    startTime: since === undefined ? undefined : new Date(since).toISOString(),
  });
  const total = count(String(data.total), 'conversations total');
  const conversations = asArray(data.conversations);
  if (conversations.length === 0) return { items: [], total };

  const username = await sellerUsername();
  const items = conversations.flatMap((conversation): Conversation[] => {
    const latest = conversation.latestMessage ?? {};
    const seller = sideOf(latest, username);
    if (seller === null) return [];
    // The conversation's own createdDate is not read: eBay puts the last message's date in it.
    return [
      {
        id: required(conversation.conversationId, 'conversation id'),
        buyer: { username: seller.other },
        listingId:
          conversation.referenceType === 'LISTING'
            ? optionalString(conversation.referenceId)
            : null,
        lastMessage: {
          from: seller.isSender ? 'SELLER' : 'BUYER',
          createdAt: isoDate(latest.createdDate, 'message date'),
          excerpt: excerptOf(latest),
        },
      },
    ];
  });
  return { items, total };
}

const fetchMessages = async (
  client: EbayApiClient,
  conversationId: string,
  offset: number,
): Promise<GetConversationResponse> => {
  try {
    return await client.commerce.message.getConversation(conversationId, {
      conversationType: FROM_MEMBERS,
      limit: MESSAGES_PER_CALL,
      offset,
    });
  } catch (error) {
    // The call targets the conversation's own URL: a 404 is about it.
    if (ebayStatusOf(error) === 404 || hasEbayErrorId(error, INVALID_CONVERSATION_ID)) {
      throw conversationNotFound();
    }
    throw error;
  }
};

/** Every message, once each, newest first; EBAY_API_ERROR rather than a partial answer. */
const fetchAllMessages = async (
  client: EbayApiClient,
  conversationId: string,
): Promise<Map<string, EbayMessage>> => {
  // By id: a message arriving between two reads shifts eBay's pages.
  const messages = new Map<string, EbayMessage>();
  let offset = 0;
  let total: number;
  do {
    const data = await fetchMessages(client, conversationId, offset);
    if (data.conversationType !== FROM_MEMBERS) throw conversationNotFound();
    total = count(String(data.total), 'messages total');
    if (total > MAX_MESSAGES) {
      throw new AppError(
        'CONVERSATION_TOO_LARGE',
        `The conversation has more than ${MAX_MESSAGES} messages: read it on eBay`,
        { details: { limit: MAX_MESSAGES } },
      );
    }
    const page = asArray(data.messages);
    if (page.length === 0 && offset < total) throw invalidResponse('conversation incomplete');
    for (const message of page) messages.set(required(message.messageId, 'message id'), message);
    offset += page.length;
  } while (offset < total);
  return messages;
};

/** Told by the account when the message names it, else by the buyer (seller renamed since). */
const authorOf = (message: EbayMessage, username: string, buyer: string): Message['from'] => {
  const seller = sideOf(message, username);
  if (seller !== null) return seller.isSender ? 'SELLER' : 'BUYER';
  const other = sideOf(message, buyer);
  if (other === null) throw conversationNotFound();
  return other.isSender ? 'BUYER' : 'SELLER';
};

/**
 * Every message of one conversation, oldest first (Message API getConversation, which gives the
 * newest first, by 50). Either side may have been renamed: the buyer is the other member of the
 * latest message naming the seller's current username, and each message must name one of the two.
 * NOT_FOUND otherwise; CONVERSATION_TOO_LARGE above 500 messages.
 */
export async function fetchConversation(
  client: EbayApiClient,
  conversationId: string,
  sellerUsername: () => Promise<string>,
): Promise<ConversationDetails> {
  const newestFirst = [...(await fetchAllMessages(client, conversationId))]
    .map(([id, message]) => ({
      id,
      message,
      createdAt: isoDate(message.createdDate, 'message date'),
    }))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const username = await sellerUsername();
  const buyer = newestFirst
    .map(({ message }) => sideOf(message, username)?.other)
    .find((other) => other !== undefined);
  if (buyer === undefined) throw conversationNotFound();

  return {
    id: conversationId,
    buyer: { username: buyer },
    messages: newestFirst
      .map(({ id, message, createdAt }) => ({
        id,
        from: authorOf(message, username, buyer),
        createdAt,
        text: textOf(message),
        attachments: attachmentsOf(message),
      }))
      .reverse(),
  };
}
