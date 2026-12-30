import {
  MAIN_NET_LABEL,
  NETWORK_BACKEND,
  TEST_NET_LABEL,
} from '@minotaur-ergo/types';
import ergoExplorerClientFactory from '@rosen-clients/ergo-explorer';
import ergoNodeClientFactory from '@rosen-clients/ergo-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MainnetChain } from '../index';
import { DEFAULT_EXPLORER, DEFAULT_NODE, getChain, setUrl } from './chain';
import { FailoverNetwork } from './failover';

const control = vi.hoisted(() => ({ info: vi.fn(), nodeHeaders: vi.fn() }));

vi.mock('@rosen-clients/ergo-explorer', () => ({
  default: vi.fn((url: string) => ({
    v1: {
      getApiV1Info: () => control.info(url),
      getApiV1BlocksHeaders: async () => {
        if (url === 'https://first.example') throw new Error('offline');
        return {
          items: [{ timestamp: BigInt(Date.now()), powSolutions: { d: '0' } }],
        };
      },
    },
  })),
}));
vi.mock('@rosen-clients/ergo-node', () => ({
  default: vi.fn((url: string) => ({
    getNodeInfo: async () => ({ fullHeight: url.length }),
    getLastHeaders: () => control.nodeHeaders(url),
  })),
}));

/**
 * Test suite for the network of a chain
 */
describe('BaseChain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    control.info.mockImplementation(async (url: string) => ({
      height: url.length,
    }));
    control.nodeHeaders.mockImplementation(async () => [
      { timestamp: BigInt(Date.now()) },
    ]);
  });
  afterEach(() => {
    vi.useRealTimers();
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: 'https://reset.example',
      node: DEFAULT_NODE.mainnet,
    });
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: DEFAULT_NODE.mainnet,
    });
    setUrl(TEST_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: 'https://reset.test.example',
      node: DEFAULT_NODE.testnet,
    });
    setUrl(TEST_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.testnet,
      node: DEFAULT_NODE.testnet,
    });
  });

  /**
   * Test suite for setUrl function
   */
  describe('setUrl', () => {
    /**
     * @target Use a changed address at once when the type stays the same
     * @dependencies
     * - explorer and node client factories (mocked, the height is the length of the address)
     * @scenario
     * - Call setUrl with one address, then with a longer one of the same type
     * @expect
     * - The next request goes to the second address
     */
    it.each([
      [NETWORK_BACKEND.EXPLORER, ergoExplorerClientFactory],
      [NETWORK_BACKEND.NODE, ergoNodeClientFactory],
    ])(
      'should use a changed address at once for type %s',
      async (type, factory) => {
        const chain = new MainnetChain();
        chain.setUrl('https://first.example', type);
        expect(await chain.getNetwork().getHeight()).toBe(21);

        chain.setUrl('https://the-second.example', type);

        expect(await chain.getNetwork().getHeight()).toBe(26);
        expect(vi.mocked(factory).mock.calls).toEqual([
          ['https://first.example'],
          ['https://the-second.example'],
        ]);
      },
    );

    /**
     * @target Keep the network when neither the address nor the type changed
     * @dependencies
     * - explorer client factory (mocked)
     * @scenario
     * - Call setUrl twice with the same address and type
     * @expect
     * - getNetwork returns the same object, and only one client was made
     */
    it('should keep the network when nothing changed', () => {
      const chain = new MainnetChain();
      chain.setUrl('https://first.example', NETWORK_BACKEND.EXPLORER);
      const network = chain.getNetwork();

      chain.setUrl('https://first.example', NETWORK_BACKEND.EXPLORER);

      expect(chain.getNetwork()).toBe(network);
      expect(ergoExplorerClientFactory).toHaveBeenCalledTimes(1);
    });

    /**
     * @target Replace the network when only the type changed
     * @dependencies
     * - explorer and node client factories (mocked)
     * @scenario
     * - Call setUrl with the same address for the explorer, then for a node
     * @expect
     * - A node client is made for this address
     */
    it('should replace the network when the type changed', () => {
      const chain = new MainnetChain();
      chain.setUrl('https://first.example', NETWORK_BACKEND.EXPLORER);

      chain.setUrl('https://first.example', NETWORK_BACKEND.NODE);

      expect(vi.mocked(ergoNodeClientFactory).mock.calls).toEqual([
        ['https://first.example'],
      ]);
    });
  });

  it.each([
    {
      edited: 'Explorer',
      explorer: 'https://own.example',
      node: DEFAULT_NODE.mainnet,
    },
    {
      edited: 'Node',
      explorer: DEFAULT_EXPLORER.mainnet,
      node: 'http://own-node.example',
    },
  ])(
    'disables the second source when the $edited address is edited',
    ({ explorer, node }) => {
      setUrl(MAIN_NET_LABEL, {
        backend: NETWORK_BACKEND.EXPLORER,
        explorer: DEFAULT_EXPLORER.mainnet,
        node: DEFAULT_NODE.mainnet,
      });
      expect(getChain(MAIN_NET_LABEL).getNetwork()).toBeInstanceOf(
        FailoverNetwork,
      );
      setUrl(MAIN_NET_LABEL, {
        backend: NETWORK_BACKEND.EXPLORER,
        explorer,
        node,
      });
      expect(getChain(MAIN_NET_LABEL).getNetwork()).not.toBeInstanceOf(
        FailoverNetwork,
      );
    },
  );

  it('uses the testnet defaults only for testnet', () => {
    setUrl(TEST_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.testnet,
      node: DEFAULT_NODE.testnet,
    });
    expect(getChain(TEST_NET_LABEL).getNetwork()).toBeInstanceOf(
      FailoverNetwork,
    );
    setUrl(TEST_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.testnet,
      node: DEFAULT_NODE.mainnet,
    });
    expect(getChain(TEST_NET_LABEL).getNetwork()).not.toBeInstanceOf(
      FailoverNetwork,
    );
  });

  it('uses the bundled Explorer when the bundled Node is selected and fails', async () => {
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.NODE,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: DEFAULT_NODE.mainnet,
    });
    control.nodeHeaders.mockRejectedValueOnce(new Error('node offline'));
    expect(await getChain(MAIN_NET_LABEL).getNetwork().getHeight()).toBe(
      DEFAULT_EXPLORER.mainnet.length,
    );
    expect(ergoExplorerClientFactory).toHaveBeenCalledWith(
      DEFAULT_EXPLORER.mainnet,
    );
  });

  it('clears an old second source after a direct URL change', () => {
    const chain = new MainnetChain();
    chain.setUrl(DEFAULT_EXPLORER.mainnet, NETWORK_BACKEND.EXPLORER, 30_000);
    chain.setSecondSource(DEFAULT_NODE.mainnet, NETWORK_BACKEND.NODE);
    expect(chain.getNetwork()).toBeInstanceOf(FailoverNetwork);
    chain.setUrl('https://private.example', NETWORK_BACKEND.EXPLORER);
    expect(chain.getNetwork()).not.toBeInstanceOf(FailoverNetwork);
  });

  it('applies the 30-second request limit to bundled settings', async () => {
    vi.useFakeTimers();
    let settled = false;
    control.info.mockImplementation(() => new Promise(() => {}));
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: DEFAULT_NODE.mainnet,
    });
    const request = getChain(MAIN_NET_LABEL).getNetwork().getHeight();
    void request.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toBe(true);
    expect(await request).toBe(DEFAULT_NODE.mainnet.length);
  });

  it('leaves requests unbounded after an edited node setting', async () => {
    vi.useFakeTimers();
    let settled = false;
    let answer: ((value: { height: number }) => void) | undefined;
    control.info.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.EXPLORER,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: 'http://own-node.example',
    });
    const request = getChain(MAIN_NET_LABEL).getNetwork().getHeight();
    void request.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(settled).toBe(false);
    answer?.({ height: 100 });
    await expect(request).resolves.toBe(100);
  });

  it('starts no pass on the second source after an address was edited', async () => {
    let fail: ((error: Error) => void) | undefined;
    control.nodeHeaders.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.NODE,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: DEFAULT_NODE.mainnet,
    });
    const pass = getChain(MAIN_NET_LABEL).getNetworkForPass();
    await vi.waitFor(() => expect(fail).toBeDefined());

    setUrl(MAIN_NET_LABEL, {
      backend: NETWORK_BACKEND.NODE,
      explorer: DEFAULT_EXPLORER.mainnet,
      node: 'http://own-node.example',
    });
    fail?.(new Error('node offline'));

    const { network, isSecondSource } = await pass;
    expect(network).toBe(getChain(MAIN_NET_LABEL).getNetwork());
    expect(isSecondSource).toBe(false);
  });

  it('returns a pinned raw network for the whole sync pass', async () => {
    const chain = new MainnetChain();
    chain.setUrl('https://first.example', NETWORK_BACKEND.EXPLORER);
    chain.setSecondSource('https://node.example', NETWORK_BACKEND.NODE);

    const pinned = await chain.getNetworkForPass();

    expect(pinned.isSecondSource).toBe(true);
    expect(pinned.network).not.toBe(chain.getNetwork());
    expect(await pinned.network.getHeight()).toBe(
      'https://node.example'.length,
    );
  });
});
