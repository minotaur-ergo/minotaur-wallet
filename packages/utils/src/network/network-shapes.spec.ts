import { AbstractNetwork } from '@minotaur-ergo/types';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ErgoExplorerNetwork from './explorer';
import { FailoverNetwork } from './failover';
import ErgoNodeNetwork from './node';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const servers: http.Server[] = [];
const start = async (handler: Handler) => {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local port');
  return `http://127.0.0.1:${address.port}`;
};
const json = (res: http.ServerResponse, value: unknown) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
};
const html = (res: http.ServerResponse) => {
  res.setHeader('content-type', 'text/html');
  res.end('<html>upstream unavailable</html>');
};
const signed = {
  id: () => ({ to_str: () => 'signed-id' }),
  sigma_serialize_bytes: () => new Uint8Array([1, 2, 3]),
  to_json: () => ({ id: 'signed-id', inputs: [], outputs: [] }),
} as never;

describe('network response shapes with local HTTP servers', () => {
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(['node', 'explorer'])(
    'rejects HTTP 200 HTML for %s headers, height, balance, history and send',
    async (kind) => {
      let broken = '';
      const url = await start((req, res) => {
        const path = req.url?.split('?')[0] ?? '';
        const operation =
          path.includes('lastHeaders') || path.includes('blocks/headers')
            ? 'headers'
            : path.endsWith('/info')
              ? 'height'
              : path.includes('balance')
                ? 'balance'
                : path.includes('submit') || path.includes('transactions/bytes')
                  ? 'send'
                  : path.includes('byTokenId')
                    ? 'tokenBoxes'
                    : 'history';
        if (operation === broken) return html(res);
        if (operation === 'headers' && broken === 'emptyHeaders')
          return json(res, kind === 'node' ? [] : { items: [] });
        if (operation === 'history' && broken === 'incompleteHistory')
          return json(res, {});
        if (operation === 'headers')
          return json(
            res,
            kind === 'node'
              ? [{ timestamp: Date.now() }]
              : {
                  items: [{ timestamp: Date.now(), powSolutions: { d: '0' } }],
                },
          );
        if (operation === 'height')
          return json(
            res,
            kind === 'node' ? { fullHeight: 100 } : { height: 100 },
          );
        if (operation === 'balance')
          return json(
            res,
            kind === 'node'
              ? { confirmed: { nanoErgs: 7, tokens: [] } }
              : { nanoErgs: 7, tokens: [] },
          );
        if (operation === 'send')
          return json(res, kind === 'node' ? 'signed-id' : { id: 'signed-id' });
        return json(res, { total: 0, items: [] });
      });
      const network =
        kind === 'node'
          ? new ErgoNodeNetwork(url, 1000)
          : new ErgoExplorerNetwork(url, 1000);

      broken = 'headers';
      await expect(network.getLastHeaders(1)).rejects.toThrow();
      broken = 'height';
      await expect(network.getHeight()).rejects.toThrow();
      broken = 'balance';
      await expect(network.getAddressInfo('address')).rejects.toThrow();
      broken = 'history';
      const update = vi.fn(async () => {});
      await expect(
        network.syncBoxes('address', 0, update, update, update),
      ).resolves.toBe(false);
      expect(update).not.toHaveBeenCalled();
      broken = 'send';
      await expect(network.sendTx(signed)).rejects.toThrow();
      broken = 'tokenBoxes';
      await expect(
        network.getUnspentBoxByTokenId('token', 0, 1),
      ).rejects.toThrow();
      broken = 'emptyHeaders';
      await expect(network.getLastHeaders(1)).rejects.toThrow(
        'Not found headers',
      );
      broken = 'incompleteHistory';
      await expect(
        network.syncBoxes('address', 0, update, update, update),
      ).resolves.toBe(false);
      expect(update).not.toHaveBeenCalled();
      broken = '';
      await expect(
        network.syncBoxes('address', 0, update, update, update),
      ).resolves.toBe(true);
      expect(update).toHaveBeenCalledWith(100);
    },
  );

  it('switches from a node HTML header to a valid Explorer', async () => {
    const nodeUrl = await start((_req, res) => html(res));
    const explorerUrl = await start((req, res) => {
      if (req.url?.includes('blocks/headers'))
        return json(res, {
          items: [{ timestamp: Date.now(), powSolutions: { d: '0' } }],
        });
      return json(res, { height: 101 });
    });
    const node = new ErgoNodeNetwork(nodeUrl, 1000);
    const explorer = new ErgoExplorerNetwork(explorerUrl, 1000);
    const network = new FailoverNetwork(node, explorer);
    expect(await network.select()).toBe(explorer);
    expect(await network.getHeight()).toBe(101);
  });

  it('switches after an Explorer returns HTML for balance despite a good header', async () => {
    const explorerUrl = await start((req, res) => {
      if (req.url?.includes('blocks/headers'))
        return json(res, {
          items: [{ timestamp: Date.now(), powSolutions: { d: '0' } }],
        });
      return html(res);
    });
    const nodeUrl = await start((req, res) => {
      if (req.url?.includes('lastHeaders'))
        return json(res, [{ timestamp: Date.now() }]);
      return json(res, { confirmed: { nanoErgs: 7, tokens: [] } });
    });
    const network = new FailoverNetwork(
      new ErgoExplorerNetwork(explorerUrl, 1000),
      new ErgoNodeNetwork(nodeUrl, 1000),
    );
    expect(await network.getAddressInfo('address')).toEqual({
      nanoErgs: 7n,
      tokens: [],
    });
  });

  it.each(['node', 'explorer'])(
    'rejects incomplete HTTP 200 objects from %s before returning a balance',
    async (kind) => {
      let body: unknown = {};
      const url = await start((_req, res) => json(res, body));
      const network: AbstractNetwork =
        kind === 'node'
          ? new ErgoNodeNetwork(url, 1000)
          : new ErgoExplorerNetwork(url, 1000);
      await expect(network.getHeight()).rejects.toThrow();
      await expect(network.getAddressInfo('address')).rejects.toThrow();
      await expect(network.sendTx(signed)).rejects.toThrow(
        'Unexpected sendTx response',
      );
      body =
        kind === 'node'
          ? { confirmed: { nanoErgs: -1, tokens: [] } }
          : { nanoErgs: -1, tokens: [] };
      await expect(network.getAddressInfo('address')).rejects.toThrow(
        'Invalid network balance',
      );
    },
  );

  it('accepts the real node HTTP 400 pool reply for this signed transaction', async () => {
    const explorerUrl = await start((req, res) => {
      if (req.url?.includes('blocks/headers'))
        return json(res, {
          items: [{ timestamp: Date.now(), powSolutions: { d: '0' } }],
        });
      res.statusCode = 503;
      return json(res, { reason: 'down' });
    });
    const nodeUrl = await start((req, res) => {
      if (req.url?.includes('lastHeaders'))
        return json(res, [{ timestamp: Date.now() }]);
      res.statusCode = 400;
      return json(res, {
        error: 400,
        reason: 'bad.request',
        detail:
          'Pool can not accept transaction signed-id, it is already in the mempool',
      });
    });
    const network = new FailoverNetwork(
      new ErgoExplorerNetwork(explorerUrl, 1000),
      new ErgoNodeNetwork(nodeUrl, 1000),
    );
    await expect(network.sendTx(signed)).resolves.toEqual({
      txId: 'signed-id',
    });
  });

  it('retries a send when HTTP 200 returns a different transaction id', async () => {
    const explorerUrl = await start((req, res) => {
      if (req.url?.includes('blocks/headers'))
        return json(res, {
          items: [{ timestamp: Date.now(), powSolutions: { d: '0' } }],
        });
      return json(res, { id: 'another-id' });
    });
    const nodeSend = vi.fn();
    const nodeUrl = await start((req, res) => {
      if (req.url?.includes('lastHeaders'))
        return json(res, [{ timestamp: Date.now() }]);
      nodeSend();
      return json(res, 'signed-id');
    });
    const network = new FailoverNetwork(
      new ErgoExplorerNetwork(explorerUrl, 1000),
      new ErgoNodeNetwork(nodeUrl, 1000),
    );
    await expect(network.sendTx(signed)).resolves.toEqual({
      txId: 'signed-id',
    });
    expect(nodeSend).toHaveBeenCalledOnce();
  });
});
