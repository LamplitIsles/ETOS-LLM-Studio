// LiveStore's Nano ID dependency selects its Node entry in Metro. Use the same
// upstream algorithm with Expo's native secure random source instead.
import { customRandom, urlAlphabet } from '@etos/livestore-nanoid-browser';
import { getRandomValues } from 'expo-crypto';

export const nanoid = customRandom(urlAlphabet, 21, (size) => getRandomValues(new Uint8Array(size)));
