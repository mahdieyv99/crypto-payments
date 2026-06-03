import { Type } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

export interface CryptoPriceService {
  /**
   * Convert a BNB-denominated string into USD using your preferred oracle.
   */
  bnbToUsd(amountBnb: string): number;
}

export interface CryptoPaymentsModuleOptions {
  prismaService: Type<PrismaClient>;
  priceService: Type<CryptoPriceService>;
  imports?: any[];
}
