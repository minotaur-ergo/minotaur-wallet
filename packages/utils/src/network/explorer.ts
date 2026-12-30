import * as wasm from '@minotaur-ergo/ergo-lib';
import {
  BalanceInfo,
  BoxInfo,
  SpendDetail,
  TokenInfo,
} from '@minotaur-ergo/types';
import ergoExplorerClientFactory from '@rosen-clients/ergo-explorer';
import JSONBigInt from 'json-bigint';

import { JsonBI } from '../json';
import { BaseNetwork } from './baseNetwork';
import { processTransactionInput, processTransactionOutput } from './process';
import { limitClient } from './requestLimit';
import { validAmount, validHeight, validPage } from './response';

class ErgoExplorerNetwork extends BaseNetwork {
  private readonly client;
  private static MAX_ALLOWED_TX_PER_PAGE = 100;

  constructor(url: string, requestLimit?: number) {
    super();
    this.client = limitClient(ergoExplorerClientFactory(url), requestLimit);
  }

  getHeight = async (): Promise<number> => {
    const info = await this.client.v1.getApiV1Info();
    return validHeight(info?.height);
  };

  getAddressTransactionCount = async (address: string): Promise<number> => {
    const data = validPage(
      await this.client.v1.getApiV1AddressesP1Transactions(address, {
        limit: 1,
      }),
    );
    return data.total;
  };

  getLastHeaders = async (count: number) => {
    const headers = (
      await this.client.v1.getApiV1BlocksHeaders({ offset: 0, limit: count })
    ).items;
    if (!Array.isArray(headers) || headers.length === 0)
      throw new Error('Not found headers');
    return headers.map((item) => ({
      ...item,
      powSolutions: { ...item.powSolutions, d: parseInt(item.powSolutions.d) },
    }));
  };

  sendTx = async (tx: wasm.Transaction): Promise<{ txId: string }> => {
    const res = await this.client.v1.postApiV1MempoolTransactionsSubmit(
      tx.to_json() as never,
    );
    if (res?.id !== tx.id().to_str())
      throw new Error('Unexpected sendTx response');
    return { txId: res.id };
  };

  getAddressInfo = async (address: string): Promise<BalanceInfo> => {
    const res =
      await this.client.v1.getApiV1AddressesP1BalanceConfirmed(address);
    if (!res || typeof res !== 'object')
      throw new Error('Invalid network balance');
    const tokens = res.tokens ?? [];
    if (!Array.isArray(tokens)) throw new Error('Invalid network balance');
    return {
      nanoErgs: validAmount(res.nanoErgs),
      tokens: tokens.map((item) => {
        if (!item || typeof item.tokenId !== 'string')
          throw new Error('Invalid network balance');
        return { id: item.tokenId, amount: validAmount(item.amount) };
      }),
    };
  };

  getAssetDetails = async (assetId: string): Promise<TokenInfo> => {
    const tokenInfo = await this.client.v1.getApiV1TokensP1(assetId);
    const boxInfo = await this.client.v1.getApiV1BoxesP1(tokenInfo.boxId);
    return {
      name: tokenInfo.name,
      boxId: tokenInfo.boxId,
      id: tokenInfo.id,
      height: boxInfo.settlementHeight,
      decimals: tokenInfo.decimals,
      description: tokenInfo.description,
      emissionAmount: tokenInfo.emissionAmount,
      txId: boxInfo.transactionId,
    };
  };

  getBoxById = async (boxId: string): Promise<wasm.ErgoBox | undefined> => {
    const boxInfo = await this.client.v1.getApiV1BoxesP1(boxId);
    if (boxInfo !== undefined) {
      return wasm.ErgoBox.from_json(JsonBI.stringify(boxInfo));
    }
  };

  syncBoxes = async (
    address: string,
    addressHeight: number,
    updateAddressHeight: (height: number) => Promise<unknown>,
    insertOrUpdateBox: (box: BoxInfo) => Promise<unknown>,
    spendBox: (boxId: string, details: SpendDetail) => Promise<unknown>,
  ): Promise<boolean> => {
    try {
      const height = await this.getHeight();
      let toHeight = height;
      const proceedToHeight = async (proceedHeight: number) => {
        await updateAddressHeight(proceedHeight);
        addressHeight = proceedHeight;
        toHeight = height;
      };
      while (addressHeight < height) {
        let chunk = validPage(
          await this.client.v1.getApiV1AddressesP1Transactions(address, {
            limit: 1,
            offset: 0,
            fromHeight: addressHeight,
            toHeight: toHeight,
          }),
        );
        if (chunk.total > ErgoExplorerNetwork.MAX_ALLOWED_TX_PER_PAGE) {
          if (toHeight > addressHeight + 1) {
            toHeight = Math.floor((toHeight + addressHeight) / 2);
          } else {
            const header = await this.client.v1.getApiV1BlocksHeaders({
              offset: addressHeight,
              limit: 1,
              sortBy: 'height',
              sortDirection: 'asc',
            });
            if (header.items === undefined) return false;
            const block = await this.client.v1.getApiV1BlocksP1(
              header.items[0].id,
            );
            for (const tx of block.block.blockTransactions ?? []) {
              await processTransactionOutput(tx, address, insertOrUpdateBox);
            }
            for (const tx of block.block.blockTransactions ?? []) {
              await processTransactionInput(tx, address, spendBox);
            }
            await proceedToHeight(toHeight);
          }
        } else {
          if (chunk.total > 1) {
            chunk = validPage(
              await this.client.v1.getApiV1AddressesP1Transactions(address, {
                limit: ErgoExplorerNetwork.MAX_ALLOWED_TX_PER_PAGE,
                offset: 0,
                fromHeight: addressHeight,
                toHeight: toHeight,
              }),
            );
          }
          for (const tx of chunk.items ?? []) {
            await processTransactionOutput(tx, address, insertOrUpdateBox);
          }
          for (const tx of chunk.items ?? []) {
            await processTransactionInput(tx, address, spendBox);
          }
          await proceedToHeight(toHeight);
        }
      }
    } catch (e) {
      console.error(e);
      return false;
    }
    return true;
  };

  getUnspentBoxByTokenId = async (
    tokenId: string,
    offset: number,
    limit: number,
  ): Promise<Array<wasm.ErgoBox>> => {
    const boxes = await this.client.v1.getApiV1BoxesUnspentBytokenidP1(
      tokenId,
      { offset, limit },
    );
    if (boxes.items !== undefined) {
      return boxes.items.map((item) =>
        wasm.ErgoBox.from_json(JsonBI.stringify(item)),
      );
    }
    return [];
  };

  trackMempool = async (box: wasm.ErgoBox): Promise<wasm.ErgoBox> => {
    return box;
  };

  getTransaction = async (
    txId: string,
  ): Promise<{
    tx?: wasm.Transaction;
    date: string;
    boxes: Array<wasm.ErgoBox>;
  }> => {
    try {
      const res = await this.client.v1.getApiV1TransactionsP1(txId);
      if (res === undefined) return { date: '', boxes: [] };
      const boxes = (res.inputs || []).map((box) => {
        const boxJson = {
          creationHeight: box.outputCreatedAt,
          transactionId: box.outputTransactionId,
          boxId: box.boxId,
          value: box.value,
          index: box.outputIndex,
          ergoTree: box.ergoTree,
          assets: box.assets,
          additionalRegisters: box.additionalRegisters,
        };
        return wasm.ErgoBox.from_json(JsonBI.stringify(boxJson));
      });
      const txJson = {
        id: res.id,
        inputs: (res.inputs ?? []).map((item) => ({
          boxId: item.boxId,
          spendingProof: {
            proofBytes: item.spendingProof ? item.spendingProof : '',
            extension: {},
          },
        })),
        dataInputs: res.dataInputs,
        outputs: res.outputs,
      };
      const date = new Date(parseInt(res.timestamp.toString()));
      return {
        tx: wasm.Transaction.from_json(JSONBigInt.stringify(txJson)),
        date: date.toDateString() + ', ' + date.toLocaleTimeString(),
        boxes: boxes,
      };
    } catch (e) {
      console.error(e);
      return { date: '', boxes: [] };
    }
  };
}

export { ErgoExplorerNetwork as default };
