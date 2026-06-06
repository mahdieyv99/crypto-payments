# Crypto Payments Kit

Reusable NestJS services that power a production-ready crypto deposit flow:

- Deterministic BNB deposit addresses derived from a mnemonic (one per user)
- On-chain scanner that reconciles inbound deposits and credits user balances
- Automatic sweeper that moves user funds to a cold wallet after approval

> **Status:** Experimental. Extracted from a hardened production backend and published so other builders can bootstrap manual-review-friendly crypto deposits.

## Features

1. **ChainWalletService** – wraps an HD wallet, derives deposit addresses, and manages the RPC provider plus hot/cold treasury config.
2. **DepositScannerService** – cron-friendly worker that scans BSC blocks, matches deposits to derived addresses, and creates wallet ledger entries.
3. **DepositSweeperService** – sweeps per-user deposit wallets to a cold wallet, either on a schedule or manually.
4. **CryptoPaymentsModule** – NestJS module that wires the services together while allowing you to bring your own Prisma + pricing services.

## Installation

```bash
npm install crypto-payments
# or
pnpm add crypto-payments
```

Because the package relies on NestJS, Prisma, and `ethers`, they are listed as peer dependencies. Make sure they already exist in your application.

## Minimal wiring example

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { CryptoPaymentsModule } from 'crypto-payments';
import { PrismaService } from './prisma.service';
import { PriceService } from './price.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    CryptoPaymentsModule.register({
      prismaService: PrismaService,
      priceService: PriceService,
    }),
  ],
  providers: [PrismaService, PriceService],
})
export class AppModule {}
```

The module expects:

- A Prisma service with `wallet`, `walletTx`, and `chainScannerState` models similar to those outlined in this kit.
- A price service exposing `bnbToUsd(amountBnb: string): number`.

All runtime configuration (RPC URLs, gas thresholds, cron toggles, etc.) is sourced via `ConfigService` keys described in [`src/config.ts`](src/config.ts).

## Folder structure

```
crypto-payments/
├── package.json
├── README.md
├── tsconfig.json
└── src
    ├── config.ts
    ├── crypto-payments.module.ts
    ├── index.ts
    ├── interfaces.ts
    ├── tokens.ts
    └── services
        ├── chain-wallet.service.ts
        ├── deposit-scanner.service.ts
        └── deposit-sweeper.service.ts
```

## Roadmap

- Publish to npm once API surface stabilizes
- Add integration tests with a mock Prisma adapter
- Support EVM chains beyond BSC

Contributions and discussions are welcome! Open an issue or PR in the GitHub repo where you host this folder.
