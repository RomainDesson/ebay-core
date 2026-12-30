import type { EbayGateway, Order } from '../../ebay';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { IdempotencyGuard } from '../idempotency';
import { OrderService } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const ORDER_ID = '27-12345-67890';
const BODY = { carrier: 'COLISSIMO', trackingNumber: '6A123' };

const ORDER: Order = {
  id: ORDER_ID,
  createdAt: '2026-11-01T10:15:30.000Z',
  status: 'SHIPPED',
  paymentStatus: 'PAID',
  buyer: { username: 'buyer_1' },
  total: { amount: '15.00', currency: 'EUR' },
  items: [],
};

const setup = () => {
  const ebay: jest.Mocked<
    Pick<
      EbayGateway,
      | 'listOrders'
      | 'getOrder'
      | 'shipOrder'
      | 'getOrderSummary'
      | 'getOrderRecipient'
      | 'sendMessage'
      | 'listConversations'
      | 'getConversation'
    >
  > = {
    listOrders: jest.fn(),
    getOrder: jest.fn(),
    shipOrder: jest.fn().mockResolvedValue(ORDER),
    getOrderSummary: jest.fn().mockResolvedValue({ ...ORDER, status: 'SHIPPED' }),
    getOrderRecipient: jest.fn(),
    sendMessage: jest.fn(),
    listConversations: jest.fn(),
    getConversation: jest.fn(),
  };
  const { store } = createInMemoryIdempotencyStore();
  const service = new OrderService({ ebay, idempotency: new IdempotencyGuard({ store }) });
  return { ebay, store, service };
};

describe('OrderService', () => {
  describe('shipOrder with an Idempotency-Key', () => {
    it('should reserve the key on the route of the account and the order', async () => {
      // Given
      const { store, service } = setup();

      // When
      await service.shipOrder(ACCOUNT_ID, ORDER_ID, BODY, 'key-1');

      // Then
      expect(store.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: ACCOUNT_ID,
          key: 'key-1',
          route: `POST /accounts/${ACCOUNT_ID}/orders/${ORDER_ID}/shipping`,
        }),
      );
    });
  });
});
