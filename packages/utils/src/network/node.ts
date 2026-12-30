import * as wasm from '@minotaur-ergo/ergo-lib';
import {
  BalanceInfo,
  BoxInfo,
  SpendDetail,
  TokenInfo,
} from '@minotaur-ergo/types';
import ergoNodeClientFactory from '@rosen-clients/ergo-node';
import JSONBigInt from 'json-bigint';

import { JsonBI } from '../json';
import { BaseNetwork } from './baseNetwork';
import { processTransactionInput, processTransactionOutput } from './process';
import { limitClient } from './requestLimit';
import { validAmount, validHeight, validPage } from './response';

class ErgoNodeNetwork extends BaseNetwork {
  private readonly client;
  private static MAX_ALLOWED_TX_PER_PAGE = 100;

  constructor(url: string, requestLimit?: number) {
    super();
    this.client = limitClient(ergoNodeClientFactory(url), requestLimit);
  }

  getHeight = async (): Promise<number> => {
    return validHeight((await this.client.getNodeInfo())?.fullHeight);
  };

  getAddressTransactionCount = async (address: string): Promise<number> => {
    return (await this.getAddressTransactions(address, 1, 0)).total!;
  };

  getLastHeaders = async (count: number) => {
    const headers = await this.client.getLastHeaders(count);
    if (!Array.isArray(headers) || headers.length === 0)
      throw new Error('Not found headers');
    return headers;
  };

  sendTx = async (tx: wasm.Transaction): Promise<{ txId: string }> => {
    const txHex = Buffer.from(tx.sigma_serialize_bytes()).toString('hex');
    const res = await this.client.sendTransactionAsBytes(txHex);
    if (res !== tx.id().to_str()) throw new Error('Unexpected sendTx response');
    return { txId: res };
  };

  getAddressInfo = async (address: string): Promise<BalanceInfo> => {
    const res = (await this.client.getAddressBalanceTotal(address))?.confirmed;
    if (!res || !Array.isArray(res.tokens))
      throw new Error('Invalid network balance');
    return {
      nanoErgs: validAmount(res.nanoErgs),
      tokens: res.tokens.map((item) => {
        if (!item || typeof item.tokenId !== 'string')
          throw new Error('Invalid network balance');
        return { id: item.tokenId, amount: validAmount(item.amount) };
      }),
    };
  };

  getAssetDetails = async (assetId: string): Promise<TokenInfo> => {
    const tokenInfo = await this.client.getTokenById(assetId);
    const boxInfo = await this.client.getIndexedBoxById(tokenInfo.boxId);
    return {
      name: tokenInfo.name,
      boxId: tokenInfo.boxId,
      id: tokenInfo.id,
      height: boxInfo.inclusionHeight,
      decimals: tokenInfo.decimals,
      description: tokenInfo.description,
      emissionAmount: tokenInfo.emissionAmount,
      txId: boxInfo.transactionId,
    };
  };

  getBoxById = async (boxId: string): Promise<wasm.ErgoBox | undefined> => {
    const boxInfo = await this.client.getBoxById(boxId);
    if (boxInfo !== undefined) {
      return wasm.ErgoBox.from_json(JsonBI.stringify(boxInfo));
    }
  };

  protected getAddressTransactions = async (
    address: string,
    limit: number,
    offset: number,
  ) => {
    return validPage(
      await this.client.getTxsByAddress(address, { offset, limit }),
    );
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
      const proceedToHeight = async () => {
        await updateAddressHeight(height);
      };
      if (addressHeight >= height) {
        return true;
      }
      // fetch transactions from node
      let chunk = null;
      let offset = 0;
      do {
        chunk = await this.getAddressTransactions(
          address,
          ErgoNodeNetwork.MAX_ALLOWED_TX_PER_PAGE,
          offset,
        );
        offset += ErgoNodeNetwork.MAX_ALLOWED_TX_PER_PAGE;
        // add output boxes
        for (const tx of chunk.items ?? []) {
          await processTransactionOutput(tx, address, insertOrUpdateBox);
        }
        // add input boxes = spent boxes
        for (const tx of chunk.items ?? []) {
          await processTransactionInput(tx, address, spendBox);
        }
      } while ((chunk.total ?? 0) > offset);

      // update height
      await proceedToHeight();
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
    const boxes = await this.client.getBoxesByTokenId(tokenId, {
      offset,
      limit,
    });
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
      const res = await this.client.getTxById(txId);
      if (res === undefined) return { date: '', boxes: [] };
      const boxes = (res.inputs || []).map((box) =>
        wasm.ErgoBox.from_json(JsonBI.stringify(box)),
      );
      const txJson = {
        id: res.id,
        inputs: (res.inputs ?? []).map((item) => ({
          boxId: item.boxId,
          spendingProof: item.spendingProof
            ? item.spendingProof
            : {
                proofBytes: '',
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

export { ErgoNodeNetwork as default };
