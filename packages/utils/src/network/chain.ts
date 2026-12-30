import {
  MAIN_NET_LABEL,
  NETWORK_BACKEND,
  NetworkSettingType,
} from '@minotaur-ergo/types';

import { BaseChain } from './base';
import { MainnetChain } from './mainnet';
import { TestnetChain } from './testnet';

const DEFAULT_NODE = {
  mainnet: 'http://213.239.193.208:9053',
  testnet: 'http://213.239.193.208:9052',
};
const DEFAULT_EXPLORER = {
  mainnet: 'https://api.ergoplatform.com',
  testnet: 'https://api-testnet.ergoplatform.com',
};
const DEFAULT_REQUEST_LIMIT = 30 * 1000;

const availableNetworks: Array<BaseChain> = [
  new TestnetChain(),
  new MainnetChain(),
];
const getChain = (networkType: string) => {
  const filtered = availableNetworks.filter(
    (item) => item.label === networkType,
  );
  if (filtered.length > 0) {
    return filtered[0];
  }
  return availableNetworks[0];
};

const setUrl = (networkLabel: string, config: NetworkSettingType) => {
  const key = networkLabel === MAIN_NET_LABEL ? 'mainnet' : 'testnet';
  const url =
    config.backend === NETWORK_BACKEND.NODE ? config.node : config.explorer;
  const chain = getChain(networkLabel);
  // An edited endpoint is an explicit privacy choice. Never disclose its addresses
  // to the other configured source without a separate opt-in.
  const defaults =
    config.node === DEFAULT_NODE[key] &&
    config.explorer === DEFAULT_EXPLORER[key];
  chain.setUrl(
    url,
    config.backend,
    defaults ? DEFAULT_REQUEST_LIMIT : undefined,
  );
  chain.setSecondSource(
    defaults
      ? config.backend === NETWORK_BACKEND.NODE
        ? config.explorer
        : config.node
      : undefined,
    defaults
      ? config.backend === NETWORK_BACKEND.NODE
        ? NETWORK_BACKEND.EXPLORER
        : NETWORK_BACKEND.NODE
      : undefined,
  );
};

export { availableNetworks, getChain, setUrl, DEFAULT_NODE, DEFAULT_EXPLORER };
