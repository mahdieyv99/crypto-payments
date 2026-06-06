import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, PrismaClient, WalletTxStatus, WalletTxType } from '@prisma/client';
import { ethers } from 'ethers';

import { CryptoPriceService } from '../interfaces';
import { CRYPTO_PRICE, CRYPTO_PRISMA } from '../tokens';
import { ChainWalletService } from './chain-wallet.service';
import { DepositSweeperService } from './deposit-sweeper.service';

const SCANNER_KEY = 'bsc-native-bnb-deposits';

@Injectable()
export class DepositScannerService {
  private readonly logger = new Logger(DepositScannerService.name);

  constructor(
    @Inject(CRYPTO_PRISMA) private readonly prisma: PrismaClient,
    private readonly config: ConfigService,
    @Inject(CRYPTO_PRICE) private readonly price: CryptoPriceService,
    private readonly chainWallet: ChainWalletService,
    private readonly depositSweeper: DepositSweeperService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async scheduledScan(): Promise<void> {
    if (!this.isCronEnabled()) {
      this.logger.debug('Deposit scan skipped: cron disabled via DEPOSIT_SCAN_CRON_ENABLED');
      return;
    }
    try {
      const result = await this.scanOnce();
      if (result.blocksScanned > 0 || result.depositsCreated > 0) {
        this.logger.log(
          `Deposit scan finished. blocks=${result.blocksScanned}, deposits=${result.depositsCreated}, lastBlock=${result.lastScannedBlock}`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Deposit scan skipped: ${message}`);
    }
  }

  async scanOnce(options?: {
    minBlock?: number;
    maxBlocks?: number;
    tail?: boolean;
  }) {
    const provider = this.chainWallet.getProvider();
    const confirmations = this.getConfirmations();
    const latest = await provider.getBlockNumber();
    const confirmedHead = latest - confirmations;
    if (confirmedHead <= 0) {
      return { blocksScanned: 0, depositsCreated: 0, lastScannedBlock: 0 };
    }

    const maxBlocksPerChunk = this.getMaxBlocksPerRun();
    const useTailWindow = options?.tail === true;
    let forcedMinBlock =
      options?.minBlock != null
        ? Math.max(Math.min(Math.floor(options.minBlock), confirmedHead), 0)
        : null;
    if (useTailWindow) {
      const tailFloor = Math.max(confirmedHead - maxBlocksPerChunk + 1, 1);
      forcedMinBlock = forcedMinBlock != null
        ? Math.max(forcedMinBlock, tailFloor)
        : tailFloor;
    }

    const manualStartBlock = this.getManualStartBlock();
    const lookback = this.getInitialLookbackBlocks();
    const defaultStartBlock = manualStartBlock ?? Math.max(confirmedHead - lookback, 0);
    let state = await this.getState(defaultStartBlock);

    if (
      manualStartBlock == null &&
      state.lastScannedBlock < defaultStartBlock &&
      state.lastScannedBlock <= this.getFastForwardFloor()
    ) {
      const previous = state.lastScannedBlock;
      state = await this.prisma.chainScannerState.update({
        where: { key: SCANNER_KEY },
        data: { lastScannedBlock: defaultStartBlock },
      });
      this.logger.warn(
        `Deposit scanner fast-forwarded from block ${previous} to ${defaultStartBlock} to skip historical backlog`,
      );
    }

    let fromBlock = state.lastScannedBlock + 1;
    if (forcedMinBlock != null) {
      fromBlock = Math.max(forcedMinBlock, 1);
    }
    if (fromBlock > confirmedHead) {
      return {
        blocksScanned: 0,
        depositsCreated: 0,
        lastScannedBlock: state.lastScannedBlock,
      };
    }

    const manualCap =
      useTailWindow
        ? maxBlocksPerChunk
        : options?.maxBlocks != null && Number.isFinite(options.maxBlocks)
        ? Math.max(Math.floor(options.maxBlocks), 1)
        : this.getManualMaxBlocks();
    const shouldLoop = forcedMinBlock != null;
    let depositsCreated = 0;
    let totalBlocksScanned = 0;
    let cursor = fromBlock;
    let processedThrough = state.lastScannedBlock;
    const wallets = (await this.prisma.wallet.findMany({
      where: { depositAddress: { not: null } },
      select: { userId: true, depositAddress: true },
    })) as { userId: string; depositAddress: string | null }[];
    const addressToUser = new Map<string, string>(
      wallets
        .filter((wallet) => !!wallet.depositAddress)
        .map((wallet) => [wallet.depositAddress!.toLowerCase(), wallet.userId] as const),
    );

    while (cursor <= confirmedHead) {
      let chunkSize = Math.min(maxBlocksPerChunk, confirmedHead - cursor + 1);
      if (shouldLoop) {
        const remaining = manualCap - totalBlocksScanned;
        if (remaining <= 0) break;
        chunkSize = Math.min(chunkSize, remaining);
      }
      const chunkEnd = cursor + chunkSize - 1;

      for (let blockNumber = cursor; blockNumber <= chunkEnd; blockNumber += 1) {
        const block = await provider.getBlock(blockNumber, true);
        if (!block) continue;
        const transactions = (
          (block as unknown as { prefetchedTransactions?: readonly ethers.TransactionResponse[] })
            .prefetchedTransactions ?? block.transactions
        ) as readonly (ethers.TransactionResponse | string)[];
        if (!transactions || transactions.length === 0) continue;
        for (const tx of transactions as readonly (ethers.TransactionResponse | string)[]) {
          if (typeof tx === 'string') continue;
          if (!tx.to || tx.value <= 0n) continue;
          const userId = addressToUser.get(tx.to.toLowerCase());
          if (!userId) continue;
          const created = await this.recordDeposit({
            userId,
            txHash: tx.hash,
            amountWei: tx.value,
            blockNumber,
            fromAddress: tx.from,
            toAddress: tx.to,
          });
          if (created) depositsCreated += 1;
        }
      }
      totalBlocksScanned += chunkSize;
      processedThrough = Math.max(processedThrough, chunkEnd);
      cursor = chunkEnd + 1;
      if (!shouldLoop) break;
    }

    await this.prisma.chainScannerState.upsert({
      where: { key: SCANNER_KEY },
      create: { key: SCANNER_KEY, lastScannedBlock: processedThrough },
      update: { lastScannedBlock: processedThrough },
    });

    return {
      blocksScanned: totalBlocksScanned,
      depositsCreated,
      lastScannedBlock: processedThrough,
    };
  }

  async status() {
    const provider = this.chainWallet.getProvider();
    const [latestBlock, state] = await Promise.all([
      provider.getBlockNumber(),
      this.getState(this.getManualStartBlock() ?? 0),
    ]);
    return {
      key: SCANNER_KEY,
      latestBlock,
      confirmations: this.getConfirmations(),
      lastScannedBlock: state.lastScannedBlock,
      maxBlocksPerRun: this.getMaxBlocksPerRun(),
    };
  }

  private async recordDeposit(params: {
    userId: string;
    txHash: string;
    amountWei: bigint;
    blockNumber: number;
    fromAddress: string;
    toAddress: string;
  }): Promise<boolean> {
    const amountBnb = ethers.formatEther(params.amountWei);
    const usdSnapshot = this.price.bnbToUsd(amountBnb);

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.walletTx.create({
          data: {
            userId: params.userId,
            type: WalletTxType.DEPOSIT,
            status: WalletTxStatus.CONFIRMED,
            amountBnb: new Prisma.Decimal(amountBnb),
            usdAtTime: usdSnapshot.toFixed(8),
            txHash: params.txHash,
            note: `Deposit from ${params.fromAddress}`,
            metadata: {
              network: 'BSC',
              blockNumber: params.blockNumber,
              fromAddress: params.fromAddress,
              toAddress: params.toAddress,
            },
          },
        });
        await tx.wallet.update({
          where: { userId: params.userId },
          data: { balanceBnb: { increment: new Prisma.Decimal(amountBnb) } },
        });
      });
      try {
        await this.depositSweeper.sweepUserWallet(params.userId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Auto-sweep after deposit failed for user ${params.userId}: ${message}`,
        );
      }
      return true;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return false;
      }
      throw error;
    }
  }

  private async getState(defaultBlock = 0) {
    const existing = await this.prisma.chainScannerState.findUnique({
      where: { key: SCANNER_KEY },
    });
    if (existing) return existing;
    const envBlock = Number(this.config.get<string>('BSC_START_BLOCK', '0'));
    const initialBlock =
      Number.isFinite(defaultBlock) && defaultBlock >= 0 ? Math.floor(defaultBlock) : 0;
    const startBlock = Number.isFinite(envBlock) && envBlock > 0 ? envBlock : initialBlock;
    return this.prisma.chainScannerState.create({
      data: {
        key: SCANNER_KEY,
        lastScannedBlock: Math.max(startBlock, 0),
      },
    });
  }

  private getManualStartBlock(): number | null {
    const configured = Number(this.config.get<string>('DEPOSIT_SCAN_START_BLOCK'));
    return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : null;
  }

  private getInitialLookbackBlocks(): number {
    const configured = Number(this.config.get<string>('DEPOSIT_SCAN_INITIAL_LOOKBACK', '5000'));
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 5000;
  }

  private getFastForwardFloor(): number {
    const configured = Number(this.config.get<string>('DEPOSIT_SCAN_FAST_FORWARD_FLOOR', '100000'));
    return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 100000;
  }

  private getConfirmations(): number {
    const value = Number(this.config.get<string>('DEPOSIT_CONFIRMATIONS', '12'));
    return Number.isFinite(value) ? Math.max(value, 1) : 12;
  }

  private getMaxBlocksPerRun(): number {
    const value = Number(this.config.get<string>('DEPOSIT_SCAN_MAX_BLOCKS', '300'));
    return Number.isFinite(value) ? Math.min(Math.max(value, 1), 2000) : 300;
  }

  private getManualMaxBlocks(): number {
    const value = Number(this.config.get<string>('DEPOSIT_SCAN_MANUAL_MAX_BLOCKS', '25000'));
    return Number.isFinite(value) ? Math.max(value, 100) : 25_000;
  }

  private isCronEnabled(): boolean {
    const flag = this.config.get<string>('DEPOSIT_SCAN_CRON_ENABLED', 'false')?.toLowerCase();
    return flag === 'true' || flag === '1' || flag === 'yes';
  }
}
