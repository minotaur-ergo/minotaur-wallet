import { AbstractNetwork } from '@minotaur-ergo/types';

import { BaseNetwork } from './baseNetwork';
import { withRequestTimeout } from './requestLimit';

const PROBE_TIMEOUT = 6000;
const FAILED_SOURCE_DELAY = 10 * 60 * 1000;
const CHOICE_DURATION = 60 * 1000;
const STALE_BLOCK_AGE = 20 * 60 * 1000;

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } })?.response?.status;

const retryable = (error: unknown) => {
  const status = statusOf(error);
  return status === undefined || status === 429 || status >= 500;
};

const alreadyInPool = (error: unknown, txId: string) => {
  if (statusOf(error) !== 400) return false;
  const message = JSON.stringify(
    (error as { response?: { data?: unknown } }).response?.data ?? '',
  ).toLowerCase();
  return (
    message.includes('it is already in the mempool') &&
    message.includes(txId.toLowerCase())
  );
};

class FailoverNetwork extends BaseNetwork {
  private readonly failedUntil = new Map<AbstractNetwork, number>();
  private choice?: { network: AbstractNetwork; until: number };
  private checking?: Promise<AbstractNetwork>;

  constructor(
    private readonly primary: AbstractNetwork,
    private readonly secondary: AbstractNetwork,
  ) {
    super();
  }

  private hold = (network: AbstractNetwork) => {
    this.failedUntil.set(network, Date.now() + FAILED_SOURCE_DELAY);
  };

  private markFailed = (network: AbstractNetwork) => {
    const known = Date.now() < (this.failedUntil.get(network) ?? 0);
    this.hold(network);
    if (this.choice?.network === network) this.choice = undefined;
    // A running check may still choose a source that failed only now.
    if (!known) this.checking = undefined;
  };

  private headerTime = async (network: AbstractNetwork): Promise<number> => {
    const headers = await withRequestTimeout(
      network.getLastHeaders(1),
      PROBE_TIMEOUT,
    );
    if (!Array.isArray(headers) || headers.length === 0)
      throw new Error('No block header from network source');
    const raw = headers[0]?.timestamp;
    if (typeof raw !== 'bigint' && typeof raw !== 'number')
      throw new Error('Invalid block timestamp');
    const timestamp = Number(raw);
    if (!Number.isFinite(timestamp) || timestamp <= 0)
      throw new Error('Invalid block timestamp');
    return timestamp;
  };

  private usable = async (network: AbstractNetwork): Promise<boolean> => {
    if (Date.now() < (this.failedUntil.get(network) ?? 0)) return false;
    try {
      const timestamp = await this.headerTime(network);
      if (timestamp >= Date.now() - STALE_BLOCK_AGE) return true;
    } catch {
      // An invalid or unanswered header makes the source unusable.
    }
    this.hold(network);
    return false;
  };

  select = (): Promise<AbstractNetwork> => {
    if (this.choice && Date.now() < this.choice.until)
      return Promise.resolve(this.choice.network);
    if (this.checking) return this.checking;
    const check = Promise.resolve()
      .then(async () => {
        let network = this.primary;
        // A call may fail during this check. Then a newer check asks the
        // second source, and the result of this one is out of date.
        if (
          !(await this.usable(this.primary)) &&
          this.checking === check &&
          (await this.usable(this.secondary))
        )
          network = this.secondary;
        if (this.checking !== check) return this.select();
        this.choice = { network, until: Date.now() + CHOICE_DURATION };
        return network;
      })
      .finally(() => {
        if (this.checking === check) this.checking = undefined;
      });
    this.checking = check;
    return check;
  };

  isSecondary = (network: AbstractNetwork) => network === this.secondary;

  reportFailure = (network: AbstractNetwork, error: unknown) => {
    if (retryable(error)) this.markFailed(network);
  };

  private run = async <T>(
    operation: (network: AbstractNetwork) => Promise<T>,
    txId?: string,
  ): Promise<T> => {
    const first = await this.select();
    try {
      return await operation(first);
    } catch (error) {
      if (txId && alreadyInPool(error, txId)) return { txId } as T;
      if (!retryable(error)) throw error;
      this.markFailed(first);
      const second = await this.select();
      if (second === first) throw error;
      try {
        return await operation(second);
      } catch (secondError) {
        if (txId && alreadyInPool(secondError, txId)) return { txId } as T;
        if (retryable(secondError)) this.markFailed(second);
        throw secondError;
      }
    }
  };

  getHeight: AbstractNetwork['getHeight'] = () =>
    this.run((network) => network.getHeight());
  getAddressTransactionCount: AbstractNetwork['getAddressTransactionCount'] = (
    address,
  ) => this.run((network) => network.getAddressTransactionCount(address));
  getLastHeaders: AbstractNetwork['getLastHeaders'] = (count) =>
    this.run((network) => network.getLastHeaders(count));
  getContext: AbstractNetwork['getContext'] = () =>
    this.run((network) => network.getContext());
  sendTx: AbstractNetwork['sendTx'] = (tx) =>
    this.run((network) => network.sendTx(tx), tx.id().to_str());
  getAddressInfo: AbstractNetwork['getAddressInfo'] = (address) =>
    this.run((network) => network.getAddressInfo(address));
  getAssetDetails: AbstractNetwork['getAssetDetails'] = (assetId) =>
    this.run((network) => network.getAssetDetails(assetId));
  getBoxById: AbstractNetwork['getBoxById'] = (boxId) =>
    this.run((network) => network.getBoxById(boxId));
  // Database callbacks make a partly completed box sync unsafe to retry.
  syncBoxes: AbstractNetwork['syncBoxes'] = async (...args) => {
    const network = await this.select();
    const complete = await network.syncBoxes(...args);
    if (!complete) this.markFailed(network);
    return complete;
  };
  getTransaction: AbstractNetwork['getTransaction'] = (txId) =>
    this.run((network) => network.getTransaction(txId));
  getUnspentBoxByTokenId: AbstractNetwork['getUnspentBoxByTokenId'] = (
    tokenId,
    offset,
    limit,
  ) =>
    this.run((network) =>
      network.getUnspentBoxByTokenId(tokenId, offset, limit),
    );
  trackMempool: AbstractNetwork['trackMempool'] = async (box) => box;
}

export { FailoverNetwork };
