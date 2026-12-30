import { AbstractNetwork } from '@minotaur-ergo/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FailoverNetwork } from './failover';

const now = Date.parse('2026-12-30T12:00:00Z');
const header = (ageMinutes = 2) => ({
  timestamp: BigInt(now - ageMinutes * 60_000),
});
const error = (status: number, reason: string) => ({
  response: { status, data: { reason } },
});

const source = () => ({
  getLastHeaders: vi.fn(async () => [header()]),
  getHeight: vi.fn(async () => 100),
  getAddressInfo: vi.fn(async () => ({ nanoErgs: 7n, tokens: [] })),
  getContext: vi.fn(async () => ({ source: 'first' })),
  syncBoxes: vi.fn(async () => true),
  sendTx: vi.fn(async () => ({ txId: 'signed-id' })),
});
const route = (
  first: ReturnType<typeof source>,
  second: ReturnType<typeof source>,
) =>
  new FailoverNetwork(
    first as unknown as AbstractNetwork,
    second as unknown as AbstractNetwork,
  );
const signed = { id: () => ({ to_str: () => 'signed-id' }) } as never;

describe('second network source', () => {
  beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses the second source when the first is down', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockRejectedValue(new Error('offline'));
    const network = route(first, second);
    expect(await network.getAddressInfo('address')).toEqual({
      nanoErgs: 7n,
      tokens: [],
    });
    await network.getHeight();
    expect(second.getAddressInfo).toHaveBeenCalledWith('address');
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
    expect(first.getAddressInfo).not.toHaveBeenCalled();
  });

  it('times out a slow first source and uses the second', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const first = source();
    const second = source();
    first.getLastHeaders.mockImplementation(() => new Promise(() => {}));
    const height = route(first, second).getHeight();
    let settled = false;
    void height.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(settled).toBe(true);
    expect(await height).toBe(100);
    expect(second.getHeight).toHaveBeenCalledOnce();
  });

  it('uses a fresh second source when the first is more than 20 minutes behind', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockResolvedValue([header(21)]);
    second.getHeight.mockResolvedValue(101);
    expect(await route(first, second).getHeight()).toBe(101);
  });

  it('keeps a responding first source when the second is unknown', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockResolvedValue([header(21)]);
    second.getLastHeaders.mockRejectedValue(new Error('offline'));
    expect(await route(first, second).getHeight()).toBe(100);
  });

  it('reports failure when both sources are down', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockRejectedValue(new Error('first down'));
    second.getLastHeaders.mockRejectedValue(new Error('second down'));
    first.getAddressInfo.mockRejectedValue(new Error('first down'));
    second.getAddressInfo.mockRejectedValue(new Error('second down'));
    await expect(
      route(first, second).getAddressInfo('address'),
    ).rejects.toThrow('first down');
    expect(first.getAddressInfo).toHaveBeenCalledOnce();
    expect(second.getAddressInfo).not.toHaveBeenCalled();
  });

  it('keeps the second source until the first header failure has rested ten minutes', async () => {
    const first = source();
    const second = source();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    first.getLastHeaders.mockRejectedValueOnce(new Error('offline'));
    const network = route(first, second);
    expect(await network.getHeight()).toBe(100);
    expect(second.getHeight).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 10 * 60_000 - 1);
    expect(await network.getHeight()).toBe(100);
    expect(first.getHeight).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 11 * 60_000 + 1);
    first.getHeight.mockResolvedValue(102);
    expect(await network.getHeight()).toBe(102);
    expect(first.getHeight).toHaveBeenCalledOnce();
  });

  it.each([429, 500])(
    'retries a first source HTTP %i with the second',
    async (status) => {
      const first = source();
      const second = source();
      first.getAddressInfo.mockRejectedValue(error(status, 'unavailable'));
      const network = route(first, second);
      expect(await network.getAddressInfo('address')).toEqual({
        nanoErgs: 7n,
        tokens: [],
      });
      expect(second.getAddressInfo).toHaveBeenCalledOnce();
    },
  );

  it('delivers a transaction refusal without switching source', async () => {
    const first = source();
    const second = source();
    const refusal = error(400, 'invalid transaction');
    first.sendTx.mockRejectedValue(refusal);
    await expect(route(first, second).sendTx(signed)).rejects.toBe(refusal);
    expect(second.sendTx).not.toHaveBeenCalled();
  });

  it('accepts an exact already-in-pool reply on the first source or after a timeout', async () => {
    const first = source();
    const second = source();
    const accepted: string[] = [];
    first.sendTx.mockImplementation(async () => {
      accepted.push('signed-id');
      throw new Error('timeout after acceptance');
    });
    second.sendTx.mockRejectedValue(
      error(400, 'Transaction signed-id: it is already in the mempool'),
    );
    expect(await route(first, second).sendTx(signed)).toEqual({
      txId: 'signed-id',
    });
    expect(accepted).toEqual(['signed-id']);
    expect(second.sendTx).toHaveBeenCalledWith(signed);
    const alreadyFirst = source();
    const unusedSecond = source();
    alreadyFirst.sendTx.mockRejectedValue(
      error(
        400,
        'Pool can not accept transaction signed-id, it is already in the mempool',
      ),
    );
    expect(await route(alreadyFirst, unusedSecond).sendTx(signed)).toEqual({
      txId: 'signed-id',
    });
    expect(unusedSecond.sendTx).not.toHaveBeenCalled();
  });

  it('does not use a stale second source after the first fails', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockRejectedValue(new Error('offline'));
    second.getLastHeaders.mockResolvedValue([header(21)]);
    const network = route(first, second);
    expect(await network.select()).toBe(first);
    expect(second.getHeight).not.toHaveBeenCalled();
  });

  it('keeps a failed address source out for ten minutes even when its headers work', async () => {
    const first = source();
    const second = source();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    first.getAddressInfo.mockRejectedValue(
      error(503, 'address index unavailable'),
    );
    const network = route(first, second);
    expect(await network.getAddressInfo('address')).toEqual({
      nanoErgs: 7n,
      tokens: [],
    });
    clock.mockReturnValue(now + 2 * 60_000 + 1);
    expect(await network.getHeight()).toBe(100);
    expect(first.getHeight).not.toHaveBeenCalled();
    expect(second.getHeight).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 10 * 60_000 - 1);
    expect(await network.getHeight()).toBe(100);
    expect(first.getHeight).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 11 * 60_000 + 1);
    first.getHeight.mockResolvedValue(101);
    expect(await network.getHeight()).toBe(101);
  });

  it('does not hand out a stale first source while checking a slower second', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockResolvedValue([header(21)]);
    let answer: ((headers: ReturnType<typeof header>[]) => void) | undefined;
    second.getLastHeaders.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const network = route(first, second);
    const a = network.select();
    await vi.waitFor(() => expect(answer).toBeDefined());
    const b = network.select();
    answer?.([header()]);
    expect(await Promise.all([a, b])).toEqual([second, second]);
    expect(first.getLastHeaders).toHaveBeenCalledOnce();
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
  });

  it.each([
    ['a new', 2],
    ['an old', 21],
  ])('drops a check with %s header after a call failure', async (_, age) => {
    const first = source();
    const second = source();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const network = route(first, second);
    await network.select();
    let failCall: ((error: unknown) => void) | undefined;
    first.getAddressInfo.mockImplementation(
      () =>
        new Promise((_, reject) => {
          failCall = reject;
        }),
    );
    const result = network.getAddressInfo('address').then(
      (value) => value,
      (error) => error,
    );
    await vi.waitFor(() => expect(failCall).toBeDefined());

    clock.mockReturnValue(now + 61_000);
    let finishHeader:
      | ((headers: ReturnType<typeof header>[]) => void)
      | undefined;
    first.getLastHeaders.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishHeader = resolve;
        }),
    );
    const oldCheck = network.select();
    await vi.waitFor(() => expect(finishHeader).toBeDefined());
    failCall?.(error(503, 'address failed'));
    expect(await result).toEqual({ nanoErgs: 7n, tokens: [] });

    finishHeader?.([header(age)]);
    expect(await oldCheck).toBe(second);
    expect(await network.select()).toBe(second);
    expect(second.getAddressInfo).toHaveBeenCalledOnce();
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
  });

  it('checks the second source once when several calls fail', async () => {
    const first = source();
    const second = source();
    const network = route(first, second);
    await network.select();
    const fail: ((error: unknown) => void)[] = [];
    first.getAddressInfo.mockImplementation(
      () => new Promise((_, reject) => fail.push(reject)),
    );
    const calls = ['a', 'b', 'c'].map((address) =>
      network.getAddressInfo(address),
    );
    await vi.waitFor(() => expect(fail).toHaveLength(3));

    let answer: ((headers: ReturnType<typeof header>[]) => void) | undefined;
    second.getLastHeaders.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    fail[0](error(503, 'address failed'));
    await vi.waitFor(() => expect(answer).toBeDefined());
    fail[1](error(503, 'address failed'));
    await new Promise((resolve) => setTimeout(resolve));
    answer?.([header()]);
    await Promise.all(calls.slice(0, 2));
    fail[2](error(503, 'address failed'));
    await calls[2];

    expect(second.getAddressInfo).toHaveBeenCalledTimes(3);
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
  });

  it.each([[], [{ timestamp: NaN }]])(
    'rejects an invalid first header %j and checks the second source',
    async (headers) => {
      const first = source();
      const second = source();
      first.getLastHeaders.mockResolvedValue(headers as never);
      expect(await route(first, second).select()).toBe(second);
    },
  );

  it('keeps a 60-second choice instead of probing for every call', async () => {
    const first = source();
    const second = source();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const network = route(first, second);
    await network.select();
    clock.mockReturnValue(now + 59_000);
    await network.select();
    expect(first.getLastHeaders).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 61_000);
    await network.select();
    expect(first.getLastHeaders).toHaveBeenCalledTimes(2);
  });

  it.each([
    error(500, 'Connection pool already exhausted'),
    error(
      400,
      'Double spending attempt: input already spent in mempool by other-tx',
    ),
    error(400, 'it is already in the mempool for another-id'),
    error(400, 'Transaction is invalid'),
  ])('keeps a second-source refusal as an error: %j', async (refusal) => {
    const first = source();
    const second = source();
    first.sendTx.mockRejectedValue(new Error('timeout'));
    second.sendTx.mockRejectedValue(refusal);
    await expect(route(first, second).sendTx(signed)).rejects.toBe(refusal);
  });

  it('does not retry a partly completed direct box sync on another source', async () => {
    const first = source();
    const second = source();
    first.syncBoxes.mockResolvedValue(false);
    const network = route(first, second);
    expect(
      await network.syncBoxes(
        'address',
        0,
        async () => {},
        async () => {},
        async () => {},
      ),
    ).toBe(false);
    expect(second.syncBoxes).not.toHaveBeenCalled();
    expect(await network.select()).toBe(second);
  });

  it('retries context construction on the second source', async () => {
    const first = source();
    const second = source();
    first.getContext.mockRejectedValue(new Error('empty headers'));
    second.getContext.mockResolvedValue({ source: 'second' });
    expect(await route(first, second).getContext()).toEqual({
      source: 'second',
    });
  });

  it('tries the first source once if the chosen second source fails', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockRejectedValue(new Error('header down'));
    second.getHeight.mockRejectedValue(error(503, 'height down'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const network = route(first, second);
    expect(await network.getHeight()).toBe(100);
    expect(second.getHeight).toHaveBeenCalledOnce();
    expect(first.getHeight).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 61_000);
    expect(await network.select()).toBe(first);
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
  });

  it('rests a failed second attempt instead of choosing it again', async () => {
    const first = source();
    const second = source();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    first.getHeight.mockRejectedValue(error(503, 'primary unavailable'));
    second.getHeight.mockRejectedValue(error(503, 'secondary unavailable'));
    const network = route(first, second);
    await expect(network.getHeight()).rejects.toEqual(
      error(503, 'secondary unavailable'),
    );
    clock.mockReturnValue(now + 61_000);
    expect(await network.select()).toBe(first);
    expect(second.getLastHeaders).toHaveBeenCalledOnce();
  });

  it('drops the second source choice after its pinned pass fails', async () => {
    const first = source();
    const second = source();
    first.getLastHeaders.mockRejectedValue(new Error('header down'));
    const network = route(first, second);
    expect(await network.select()).toBe(second);
    await network.reportFailure(
      second as unknown as AbstractNetwork,
      error(503, 'balance down'),
    );
    expect(await network.select()).toBe(first);
  });
});
