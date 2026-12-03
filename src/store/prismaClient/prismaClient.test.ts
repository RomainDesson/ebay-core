import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { createPrismaClient } from '.';

jest.mock('@prisma/adapter-pg', () => ({ PrismaPg: jest.fn() }));
jest.mock('../../generated/prisma/client', () => ({ PrismaClient: jest.fn() }));

describe('createPrismaClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should build a PrismaClient using a pg adapter on the given url', () => {
    const url = 'postgresql://ebay:secret@localhost:5432/ebay_core';

    const client = createPrismaClient(url);

    expect(PrismaPg).toHaveBeenCalledTimes(1);
    expect(PrismaPg).toHaveBeenCalledWith({ connectionString: url });
    const adapter = jest.mocked(PrismaPg).mock.instances[0];
    expect(PrismaClient).toHaveBeenCalledTimes(1);
    expect(PrismaClient).toHaveBeenCalledWith({ adapter });
    expect(jest.mocked(PrismaClient).mock.calls[0][0]?.adapter).toBe(adapter);
    expect(client).toBe(jest.mocked(PrismaClient).mock.instances[0]);
  });
});
