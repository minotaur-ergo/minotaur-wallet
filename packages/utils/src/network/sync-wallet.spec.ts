import { AbstractNetwork } from '@minotaur-ergo/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncWallet } from '../../../../apps/wallet/src/action/sync';
import ErgoExplorerNetwork from './explorer';
import { FailoverNetwork } from './failover';
import ErgoNodeNetwork from './node';

const mock = vi.hoisted(() => ({
  getNetworkForPass: vi.fn(),
  reportPassFailure: vi.fn(),
  getWalletAddresses: vi.fn(),
  getAddressById: vi.fn(),
  updateAddressHeight: vi.fn(),
  insertBalance: vi.fn(),
  getAddressBalances: vi.fn(),
  getAddressUnspentBoxes: vi.fn(),
  deleteBoxForAddress: vi.fn(),
  insertOrUpdateBox: vi.fn(),
  spendBox: vi.fn(),
  getUnFetchedAssets: vi.fn(),
  getUnConfirmedAssets: vi.fn(),
  createOrUpdateAsset: vi.fn(),
  dispatch: vi.fn(),
  node: {
    getNodeInfo: vi.fn(),
    getAddressBalanceTotal: vi.fn(),
    getTxsByAddress: vi.fn(),
  },
  explorer: {
    getApiV1Info: vi.fn(),
    getApiV1AddressesP1BalanceConfirmed: vi.fn(),
    getApiV1AddressesP1Transactions: vi.fn(),
  },
}));

vi.mock('@rosen-clients/ergo-node', () => ({ default: () => mock.node }));
vi.mock('@rosen-clients/ergo-explorer', () => ({
  default: () => ({ v1: mock.explorer }),
}));
vi.mock('./process', () => ({
  processTransactionOutput: async (
    _tx: unknown,
    _address: string,
    insert: (box: unknown) => Promise<unknown>,
  ) => insert({ id: 'late-box' }),
  processTransactionInput: async () => {},
}));
vi.mock('@minotaur-ergo/utils', () => ({
  getChain: () => ({
    getNetworkForPass: mock.getNetworkForPass,
    reportPassFailure: mock.reportPassFailure,
  }),
  createEmptyArrayWithIndex: (length: number) =>
    Array.from({ length }, (_, i) => i),
}));
vi.mock('@/db/entities/AddressValueInfo', () => ({
  AddressValueType: { Confirmed: 'confirmed' },
}));
vi.mock('@/store', () => ({
  default: {
    getState: () => ({ wallet: { balances: {} } }),
    dispatch: mock.dispatch,
  },
}));
vi.mock('@/store/reducer/wallet', () => ({
  setBalances: (value: unknown) => value,
}));
vi.mock('@/action/box', () => ({
  deserialize: (serialized: string) => ({
    value: () => ({ as_i64: () => ({ to_str: () => serialized }) }),
    tokens: () => ({ len: () => 0 }),
  }),
}));
vi.mock('@/action/db', () => ({
  AddressDbAction: {
    getInstance: () => ({
      getWalletAddresses: mock.getWalletAddresses,
      getAddressById: mock.getAddressById,
      updateAddressHeight: mock.updateAddressHeight,
    }),
  },
  AddressValueDbAction: {
    getInstance: () => ({
      insertBalance: mock.insertBalance,
      getAddressBalances: mock.getAddressBalances,
    }),
  },
  AssetDbAction: {
    getInstance: () => ({
      getUnFetchedAssets: mock.getUnFetchedAssets,
      getUnConfirmedAssets: mock.getUnConfirmedAssets,
      createOrUpdateAsset: mock.createOrUpdateAsset,
    }),
  },
  BoxDbAction: {
    getInstance: () => ({
      getAddressUnspentBoxes: mock.getAddressUnspentBoxes,
      deleteBoxForAddress: mock.deleteBoxForAddress,
      insertOrUpdateBox: mock.insertOrUpdateBox,
      spendBox: mock.spendBox,
    }),
  },
}));

const address = {
  id: 1,
  address: 'test-address',
  process_height: 0,
  network_type: 'Main Net',
};
const wallet = { id: 1, networkType: 'Main Net' } as never;
const goodNetwork = () => ({
  getHeight: vi.fn(async () => 100),
  getAddressInfo: vi.fn(async () => ({ nanoErgs: 7n, tokens: [] })),
  syncBoxes: vi.fn(async () => true),
});

describe('syncWallet source safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getNetworkForPass.mockReset();
    mock.reportPassFailure.mockReset();
    mock.getWalletAddresses.mockResolvedValue([address]);
    mock.getAddressById.mockResolvedValue([{ process_height: 100 }]);
    mock.getAddressBalances.mockResolvedValue([{ token_id: '', amount: 7n }]);
    mock.getAddressUnspentBoxes.mockResolvedValue([{ serialized: '7' }]);
    mock.getUnFetchedAssets.mockResolvedValue([]);
    mock.getUnConfirmedAssets.mockResolvedValue([]);
    mock.node.getNodeInfo.mockResolvedValue({ fullHeight: 100 });
    mock.node.getAddressBalanceTotal.mockResolvedValue({
      confirmed: { nanoErgs: 7, tokens: [] },
    });
    mock.explorer.getApiV1Info.mockResolvedValue({ height: 100 });
    mock.explorer.getApiV1AddressesP1BalanceConfirmed.mockResolvedValue({
      nanoErgs: 7n,
      tokens: [],
    });
  });
  afterEach(() => vi.useRealTimers());

  it('skips boxes and verification when this address balance fails', async () => {
    const network = goodNetwork();
    network.getAddressInfo.mockRejectedValue(new Error('offline'));
    mock.getNetworkForPass.mockResolvedValue({
      network,
      isSecondSource: false,
    });
    await syncWallet(wallet);
    expect(network.syncBoxes).not.toHaveBeenCalled();
    expect(mock.insertBalance).not.toHaveBeenCalled();
    expect(mock.deleteBoxForAddress).not.toHaveBeenCalled();
    expect(mock.reportPassFailure).toHaveBeenCalledOnce();
  });

  it('does not verify an address whose box sync failed', async () => {
    const network = goodNetwork();
    network.syncBoxes.mockResolvedValue(false);
    mock.getNetworkForPass.mockResolvedValue({
      network,
      isSecondSource: false,
    });
    await syncWallet(wallet);
    expect(mock.getAddressById).not.toHaveBeenCalled();
    expect(mock.deleteBoxForAddress).not.toHaveBeenCalled();
    expect(mock.reportPassFailure).toHaveBeenCalledOnce();
  });

  it('verifies a complete address despite another address failing', async () => {
    mock.getWalletAddresses.mockResolvedValue([
      address,
      { ...address, id: 2, address: 'failed-address' },
      { ...address, id: 3, address: 'failed-address-2' },
    ]);
    const network = goodNetwork();
    network.getAddressInfo.mockImplementation(async (value: string) => {
      if (value.startsWith('failed-address')) throw new Error('offline');
      return { nanoErgs: 7n, tokens: [] };
    });
    mock.getNetworkForPass.mockResolvedValue({
      network,
      isSecondSource: false,
    });
    await syncWallet(wallet);
    expect(mock.getAddressUnspentBoxes).toHaveBeenCalledWith([1]);
    expect(mock.deleteBoxForAddress).not.toHaveBeenCalled();
    expect(network.getAddressInfo).toHaveBeenCalledTimes(3);
    expect(mock.reportPassFailure).toHaveBeenCalledOnce();
  });

  it('verifies a complete address before an asset detail fails', async () => {
    const network = {
      ...goodNetwork(),
      getAssetDetails: vi.fn(async () => {
        throw new Error('asset unavailable');
      }),
    };
    mock.getNetworkForPass.mockResolvedValue({
      network,
      isSecondSource: false,
    });
    mock.getUnFetchedAssets.mockResolvedValue([{ asset_id: 'token' }]);
    await expect(syncWallet(wallet)).resolves.toBeUndefined();
    expect(mock.getAddressUnspentBoxes).toHaveBeenCalledWith([1]);
    expect(mock.deleteBoxForAddress).not.toHaveBeenCalled();
    expect(mock.reportPassFailure).toHaveBeenCalledOnce();
  });

  it('skips destructive verification on the second source', async () => {
    mock.getNetworkForPass.mockResolvedValue({
      network: goodNetwork(),
      isSecondSource: true,
    });
    await syncWallet(wallet);
    expect(mock.getAddressById).not.toHaveBeenCalled();
    expect(mock.deleteBoxForAddress).not.toHaveBeenCalled();
  });

  it('leaves an address unchanged when the selected source is below its process height', async () => {
    mock.getWalletAddresses.mockResolvedValue([
      { ...address, process_height: 200 },
    ]);
    const network = goodNetwork();
    mock.getNetworkForPass.mockResolvedValue({ network, isSecondSource: true });
    await syncWallet(wallet);
    expect(network.getAddressInfo).not.toHaveBeenCalled();
    expect(network.syncBoxes).not.toHaveBeenCalled();
    expect(mock.insertBalance).not.toHaveBeenCalled();
    expect(mock.updateAddressHeight).not.toHaveBeenCalled();
    expect(mock.getAddressById).not.toHaveBeenCalled();
  });

  it('retries once on the second source when the first answers headers but fails on an address', async () => {
    const first = {
      ...goodNetwork(),
      getLastHeaders: vi.fn(async () => [{ timestamp: BigInt(Date.now()) }]),
    };
    const second = {
      ...goodNetwork(),
      getLastHeaders: vi.fn(async () => [{ timestamp: BigInt(Date.now()) }]),
    };
    first.getAddressInfo.mockRejectedValue({ response: { status: 503 } });
    const route = new FailoverNetwork(
      first as unknown as AbstractNetwork,
      second as unknown as AbstractNetwork,
    );
    mock.getNetworkForPass.mockImplementation(async () => {
      const network = await route.select();
      return { network, isSecondSource: route.isSecondary(network) };
    });
    mock.reportPassFailure.mockImplementation((network, error) =>
      route.reportFailure(network, error),
    );
    await syncWallet(wallet);
    expect(first.getAddressInfo).toHaveBeenCalledOnce();
    expect(first.syncBoxes).not.toHaveBeenCalled();
    expect(second.getAddressInfo).toHaveBeenCalledOnce();
    expect(second.syncBoxes).toHaveBeenCalledOnce();
    expect(mock.reportPassFailure).toHaveBeenCalledTimes(1);
    expect(mock.getNetworkForPass).toHaveBeenCalledTimes(2);
  });

  it('does not throw or retry in a loop when both sources fail', async () => {
    const first = goodNetwork();
    const second = goodNetwork();
    first.getHeight.mockRejectedValue(new Error('first down'));
    second.getHeight.mockRejectedValue(new Error('second down'));
    mock.getNetworkForPass
      .mockResolvedValueOnce({ network: first, isSecondSource: false })
      .mockResolvedValueOnce({ network: second, isSecondSource: true });
    await expect(syncWallet(wallet)).resolves.toBeUndefined();
    expect(first.getHeight).toHaveBeenCalledOnce();
    expect(second.getHeight).toHaveBeenCalledOnce();
    expect(mock.reportPassFailure).toHaveBeenCalledTimes(2);
    expect(mock.getNetworkForPass).toHaveBeenCalledTimes(2);
  });

  it.each(['node', 'explorer'])(
    'finishes a %s history above 10,000 transactions and 30 seconds in total',
    async (source) => {
      vi.useFakeTimers();
      const delay = <T>(value: T) =>
        new Promise<T>((resolve) => setTimeout(() => resolve(value), 500));
      const page = Array.from({ length: 100 }, () => ({}));
      mock.node.getTxsByAddress.mockImplementation(async () =>
        delay({ total: 10_100, items: page }),
      );
      mock.explorer.getApiV1Info.mockResolvedValue({ height: 101 });
      mock.explorer.getApiV1AddressesP1Transactions.mockImplementation(
        async (
          _address: string,
          params: { fromHeight: number; toHeight: number },
        ) =>
          delay(
            params.toHeight - params.fromHeight > 1
              ? { total: 10_100, items: [] }
              : { total: 100, items: page },
          ),
      );
      const network =
        source === 'node'
          ? new ErgoNodeNetwork('http://fake', 30_000)
          : new ErgoExplorerNetwork('http://fake', 30_000);
      mock.getNetworkForPass.mockResolvedValue({
        network,
        isSecondSource: true,
      });
      const started = Date.now();
      let completedAt = 0;
      const sync = syncWallet(wallet);
      void sync.then(() => {
        completedAt = Date.now() - started;
      });
      await vi.advanceTimersByTimeAsync(500_000);
      await sync;
      expect(completedAt).toBeGreaterThan(30_000);
      expect(mock.updateAddressHeight).toHaveBeenCalledWith(
        1,
        source === 'node' ? 100 : 101,
      );
      expect(mock.insertOrUpdateBox).toHaveBeenCalledTimes(10_100);
      expect(
        source === 'node'
          ? mock.node.getTxsByAddress.mock.calls.length
          : mock.explorer.getApiV1AddressesP1Transactions.mock.calls.length,
      ).toBeGreaterThan(60);
    },
  );

  it.each(['node', 'explorer'])(
    'stops a %s history on one timed-out request and ignores its late response',
    async (source) => {
      vi.useFakeTimers();
      let respond:
        | ((value: { total: number; items: unknown[] }) => void)
        | undefined;
      mock.node.getTxsByAddress.mockImplementation(
        async (_address: string, params: { offset: number }) =>
          params.offset === 0
            ? { total: 250, items: [] }
            : new Promise((resolve) => {
                respond = resolve;
              }),
      );
      mock.explorer.getApiV1AddressesP1Transactions.mockImplementation(
        async (
          _address: string,
          params: { fromHeight: number; toHeight: number },
        ) =>
          params.fromHeight === 0 && params.toHeight === 100
            ? { total: 150, items: [] }
            : new Promise((resolve) => {
                respond = resolve;
              }),
      );
      const network =
        source === 'node'
          ? new ErgoNodeNetwork('http://fake', 50)
          : new ErgoExplorerNetwork('http://fake', 50);
      const insert = vi.fn(async () => {});
      const sync = network.syncBoxes(
        'address',
        0,
        mock.updateAddressHeight,
        insert,
        mock.spendBox,
      );
      let finished = false;
      void sync.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(51);
      expect(finished).toBe(true);
      expect(await sync).toBe(false);
      expect(mock.updateAddressHeight).not.toHaveBeenCalled();
      respond?.({ total: 0, items: [{}] });
      await vi.advanceTimersByTimeAsync(1);
      expect(insert).not.toHaveBeenCalled();
      expect(mock.updateAddressHeight).not.toHaveBeenCalled();
    },
  );
});
