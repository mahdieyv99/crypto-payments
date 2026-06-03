import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, PrismaClient, WalletTxStatus, WalletTxType } from '@prisma/client';
import { ethers } from 'ethers';

import { CRYPTO_PRISMA } from '../tokens';
import { ChainWalletService } from './chain-wallet.service';

@Injectable()
export class DepositSweeperService {
  private readonly logger = new Logger(DepositSweeperService.name);
  private isRunning = false;

  constructor(
    @Inject(CRYPTO_PRISMA) private readonly prisma: PrismaClient,
    private readonly config: ConfigService,
    private readonly chainWallet: ChainWalletService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async scheduledSweep(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.sweepOnce();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Deposit sweep skipped: ${message}`);
    } finally {
      this.isRunning = false;
    }
  }

  async sweepOnce(): Promise<{ checked: number; swept: number }> {
    const destination =
      this.chainWallet.getColdWalletAddress() ?? this.chainWallet.getHotWalletAddress();
    if (!destination) {
      this.logger.warn(
        'Deposit sweep skipped: neither COLD_WALLET_ADDRESS nor HOT_WALLET_ADDRESS is configured',
      );
      return { checked: 0, swept: 0 };
    }

    const provider = this.chainWallet.getProvider();
    const minBalanceWei = this.getMinBalanceWei();
    const gasLimit = this.getGasLimit();
    const wallets = await this.prisma.wallet.findMany({
      where: {
        depositAddress: { not: null },
        depositDerivationIndex: { not: null },
      },
      select: {
        userId: true,
        depositAddress: true,
        depositDerivationIndex: true,
      },
    });

    let sweptCount = 0;
    for (const wallet of wallets) {
      const address = wallet.depositAddress;
      const index = wallet.depositDerivationIndex;
      if (!address || index === null || index === undefined) continue;

      const balance = await provider.getBalance(address);
      if (balance < minBalanceWei) continue;

      const gasPrice = await this.getGasPrice(provider);
      const gasCost = gasPrice * gasLimit;
      if (balance <= gasCost) {
        this.logger.debug(
          `Skipping sweep for ${address}: balance too small after gas (${ethers.formatEther(balance)} BNB)`,
        );
        continue;
      }

      const sweepAmount = balance - gasCost;
      try {
        const signer = this.chainWallet.getDepositSigner(index, provider);
        const tx = await signer.sendTransaction({
          to: destination,
          value: sweepAmount,
          gasLimit,
          gasPrice,
        });
        await tx.wait(1);
        sweptCount += 1;
        this.logger.log(
          `Swept ${ethers.formatEther(sweepAmount)} BNB from ${address} (user ${wallet.userId}) to ${destination}. tx=${tx.hash}`,
        );
        await this.recordSweepMetadata(wallet.userId, tx.hash, sweepAmount, gasCost);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Failed to sweep ${address} (user ${wallet.userId}): ${message}`);
      }
    }

    if (sweptCount === 0) {
      this.logger.debug('Deposit sweep finished: no addresses met the threshold');
    }

    return { checked: wallets.length, swept: sweptCount };
  }

  async sweepUserWallet(userId: string): Promise<{ swept: boolean; txHash?: string }> {
    const destination =
      this.chainWallet.getColdWalletAddress() ?? this.chainWallet.getHotWalletAddress();
    if (!destination) {
      this.logger.warn(
        'Manual sweep skipped: neither COLD_WALLET_ADDRESS nor HOT_WALLET_ADDRESS is configured',
      );
      return { swept: false };
    }

    const wallet = await this.prisma.wallet.findUnique({
      where: { userId },
      select: {
        depositAddress: true,
        depositDerivationIndex: true,
      },
    });
    if (!wallet?.depositAddress || wallet.depositDerivationIndex == null) {
      this.logger.warn(
        `Manual sweep skipped: user ${userId} has no deposit address/derivation index`,
      );
      return { swept: false };
    }

    const provider = this.chainWallet.getProvider();
    const balance = await provider.getBalance(wallet.depositAddress);
    if (balance <= 0n) {
      this.logger.debug(
        `Manual sweep skipped: address ${wallet.depositAddress} has zero balance`,
      );
      return { swept: false };
    }

    const gasLimit = this.getGasLimit();
    const gasPrice = await this.getGasPrice(provider);
    const gasCost = gasPrice * gasLimit;
    if (balance <= gasCost) {
      this.logger.debug(
        `Manual sweep skipped: address ${wallet.depositAddress} balance is below gas cost`,
      );
      return { swept: false };
    }

    const sweepAmount = balance - gasCost;
    try {
      const signer = this.chainWallet.getDepositSigner(
        wallet.depositDerivationIndex,
        provider,
      );
      const tx = await signer.sendTransaction({
        to: destination,
        value: sweepAmount,
        gasLimit,
        gasPrice,
      });
      await tx.wait(1);
      await this.recordSweepMetadata(userId, tx.hash, sweepAmount, gasCost);
      this.logger.log(
        `Manual sweep moved ${ethers.formatEther(sweepAmount)} BNB from ${wallet.depositAddress} to ${destination}. tx=${tx.hash}`,
      );
      return { swept: true, txHash: tx.hash };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Manual sweep failed for user ${userId} (${wallet.depositAddress}): ${message}`,
      );
      throw error;
    }
  }

  private async recordSweepMetadata(
    userId: string,
    txHash: string,
    amountWei: bigint,
    gasCostWei: bigint,
  ) {
    const amountBnb = ethers.formatEther(amountWei);
    const gasBnb = ethers.formatEther(gasCostWei);
    await this.prisma.walletTx.create({
      data: {
        userId,
        type: WalletTxType.ADJUSTMENT,
        status: WalletTxStatus.CONFIRMED,
        amountBnb: new Prisma.Decimal('0'),
        note: 'Deposit swept to hot wallet',
        txHash,
        metadata: {
          sweepAmountBnb: amountBnb,
          gasCostBnb: gasBnb,
          destination:
            this.chainWallet.getColdWalletAddress() ?? this.chainWallet.getHotWalletAddress(),
        },
      },
    });
  }

  private getMinBalanceWei(): bigint {
    const configured = this.config.get<string>('DEPOSIT_SWEEP_MIN_BALANCE_BNB', '0.05');
    try {
      return ethers.parseEther(configured ?? '0.05');
    } catch (_) {
      return ethers.parseEther('0.05');
    }
  }

  private getGasLimit(): bigint {
    const configured = Number(this.config.get<string>('DEPOSIT_SWEEP_GAS_LIMIT', '21000'));
    const value = Number.isFinite(configured)
      ? Math.max(Math.floor(configured), 21_000)
      : 21_000;
    return BigInt(value);
  }

  private async getGasPrice(provider: ethers.JsonRpcProvider): Promise<bigint> {
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas;
    if (gasPrice) return gasPrice;
    return ethers.parseUnits('3', 'gwei');
  }
}
