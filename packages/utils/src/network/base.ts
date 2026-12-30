import { ErgoStateContext, NetworkPrefix } from '@minotaur-ergo/ergo-lib';
import {
  AbstractNetwork,
  ChainTypeInterface,
  NETWORK_BACKEND,
} from '@minotaur-ergo/types';

import { fakeContext } from './context';
import ErgoExplorerNetwork from './explorer';
import { FailoverNetwork } from './failover';
import ErgoNodeNetwork from './node';

abstract class BaseChain implements ChainTypeInterface {
  protected network: AbstractNetwork | undefined;
  private url: string | undefined;
  private requestLimit: number | undefined;
  private secondUrl: string | undefined;
  private secondType: NETWORK_BACKEND | undefined;
  private failover: FailoverNetwork | undefined;
  abstract readonly label: string;
  abstract readonly prefix: NetworkPrefix;

  setUrl = (
    url: string,
    networkType: NETWORK_BACKEND,
    requestLimit?: number,
  ) => {
    if (
      this.network &&
      this.url === url &&
      this.requestLimit === requestLimit
    ) {
      if (
        this.network instanceof ErgoExplorerNetwork &&
        networkType === NETWORK_BACKEND.EXPLORER
      ) {
        return;
      }
      if (
        this.network instanceof ErgoNodeNetwork &&
        networkType === NETWORK_BACKEND.NODE
      ) {
        return;
      }
    }
    this.url = url;
    this.requestLimit = requestLimit;
    this.failover = undefined;
    this.secondUrl = undefined;
    this.secondType = undefined;
    this.network =
      networkType === NETWORK_BACKEND.NODE
        ? new ErgoNodeNetwork(url, requestLimit)
        : new ErgoExplorerNetwork(url, requestLimit);
  };

  setSecondSource = (url?: string, networkType?: NETWORK_BACKEND) => {
    if (this.secondUrl === url && this.secondType === networkType) return;
    this.secondUrl = url;
    this.secondType = networkType;
    this.failover = undefined;
  };

  fakeContext = (): ErgoStateContext => {
    return fakeContext();
  };

  abstract getExplorerFront(): string;

  getNetwork = () => {
    if (!this.network) throw new Error("Network doesn't exist");
    if (!this.secondUrl || !this.secondType) return this.network;
    if (!this.failover) {
      const second =
        this.secondType === NETWORK_BACKEND.NODE
          ? new ErgoNodeNetwork(this.secondUrl, this.requestLimit)
          : new ErgoExplorerNetwork(this.secondUrl, this.requestLimit);
      this.failover = new FailoverNetwork(this.network, second);
    }
    return this.failover;
  };

  getNetworkForPass = async (): Promise<{
    network: AbstractNetwork;
    isSecondSource: boolean;
  }> => {
    const network = this.getNetwork();
    if (network instanceof FailoverNetwork) {
      const selected = await network.select();
      // The settings changed during the check.
      if (this.failover !== network) return this.getNetworkForPass();
      return {
        network: selected,
        isSecondSource: network.isSecondary(selected),
      };
    }
    return { network, isSecondSource: false };
  };

  reportPassFailure = (network: AbstractNetwork, error: unknown) => {
    this.failover?.reportFailure(network, error);
  };
}

export { BaseChain };
