import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import type { NativeAuth } from '../native-auth';
import type { ApiTransport } from '../transport';
import { readRecent, validScope } from './recent';
import { TimelineSource, type SavedScope } from './source';
import { openTimelineStore } from './store.native';
import { StoreCoordinator } from './store-coordinator';

const stores = new StoreCoordinator();
const hash = (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value);
const keyFor = async (origin: string) => `etos.expo.chatScope.${await hash(origin)}`;
export async function forgetNativeTimeline(origin: string) { await AsyncStorage.removeItem(await keyFor(origin)); }

export function makeNativeTimeline(transport: ApiTransport, auth: NativeAuth) {
  const origin = transport.origin;
  const revoked = auth.revoker(origin);
  const originKey = hash(origin);
  let source: TimelineSource;
  source = new TimelineSource({
    async load() {
      const value = await AsyncStorage.getItem(await keyFor(origin));
      if (!value) return null;
      try {
        const scope = JSON.parse(value) as SavedScope;
        if (typeof scope.ready !== 'boolean' || !await validScope(scope, hash)) return null;
        return scope;
      } catch { return null; }
    },
    async save(scope) { await AsyncStorage.setItem(await keyFor(origin), JSON.stringify(scope)); },
    clear: () => forgetNativeTimeline(origin),
    recent: signal => readRecent(transport, hash, signal),
    async open(scope, signal, scopeRejected, reauthorize, sync) {
      return stores.open(JSON.stringify([origin, scope.storeId]), signal, async () => openTimelineStore(scope, await originKey, transport, signal, scopeRejected, reauthorize, sync));
    },
    denied: revoked,
  });
  return source;
}
