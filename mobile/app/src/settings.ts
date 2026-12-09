import AsyncStorage from "@react-native-async-storage/async-storage";

// Everything the app remembers, on this phone only.
export type Settings = {
  origin: string | null;   // the PC, e.g. https://desk-pc.tail1234.ts.net:8447
  voiceOutput: boolean;    // she speaks her replies aloud
  volume: number;          // 0..2, as on the Use page
  keepAwake: boolean;      // screen stays on while she's on
  micOnStart: boolean;     // the mic opens with the app
};

export const DEFAULTS: Settings = { origin: null, voiceOutput: true, volume: 1, keepAwake: true, micOnStart: false };

const KEY = "openamika.settings.v1";

export async function loadSettings(): Promise<Settings> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const saved = JSON.parse(raw) as Partial<Settings>;
    return { ...DEFAULTS, ...saved };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSettings(s: Settings): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // not fatal: the app still works this session
  }
}
