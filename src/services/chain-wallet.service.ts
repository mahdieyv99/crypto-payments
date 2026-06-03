import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ethers } from 'ethers';

@Injectable()
export class ChainWalletService {
  constructor(private readonly config: ConfigService) {}

  getHotWalletAddress(): string | null {
    const address = this.config.get<string>('HOT_WALLET_ADDRESS');
    return address && ethers.isAddress(address) ? ethers.getAddress(address) : null;
  }

  getColdWalletAddress(): string | null {
    const address = this.config.get<string>('COLD_WALLET_ADDRESS');
    return address && ethers.isAddress(address) ? ethers.getAddress(address) : null;
  }

  getProvider(): ethers.JsonRpcProvider {
    const rpcUrl = this.config.get<string>('BSC_RPC_URL');
    if (!rpcUrl) {
      throw new ServiceUnavailableException('BSC_RPC_URL is not configured');
    }
    const chainId = Number(this.config.get<string>('BSC_CHAIN_ID', '56'));
    return new ethers.JsonRpcProvider(rpcUrl, Number.isFinite(chainId) ? chainId : 56);
  }

  getDepositSplitHotPercent(): number {
    const configured = Number(this.config.get<string>('DEPOSIT_SPLIT_HOT_PERCENT', '0'));
    if (!Number.isFinite(configured)) return 0;
    return Math.min(Math.max(configured, 0), 100);
  }

  deriveDepositWallet(index: number): { address: string; derivationIndex: number } {
    const signer = this.getDepositSigner(index);
    return {
      address: ethers.getAddress(signer.address),
      derivationIndex: index,
    };
  }

  getDepositSigner(index: number, provider?: ethers.JsonRpcProvider) {
    const mnemonic = this.config.get<string>('DEPOSIT_HD_MNEMONIC');
    if (!mnemonic) {
      throw new ServiceUnavailableException('DEPOSIT_HD_MNEMONIC is not configured');
    }
    const path = `m/44'/60'/0'/0/${index}`;
    const wallet = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, path);
    return provider ? wallet.connect(provider) : wallet;
  }

  getSplitAmounts(amountBnb: string): { hotAmountBnb: string; coldAmountBnb: string } {
    const amount = ethers.parseEther(amountBnb);
    const hotPercent = BigInt(this.getDepositSplitHotPercent());
    const hot = (amount * hotPercent) / 100n;
    const cold = amount - hot;
    return {
      hotAmountBnb: ethers.formatEther(hot),
      coldAmountBnb: ethers.formatEther(cold),
    };
  }
}
