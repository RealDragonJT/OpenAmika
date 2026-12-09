import { Fraunces_500Medium, Fraunces_500Medium_Italic } from "@expo-google-fonts/fraunces";
import { Rajdhani_500Medium, Rajdhani_600SemiBold, Rajdhani_700Bold } from "@expo-google-fonts/rajdhani";
import { useFonts } from "expo-font";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { displayAddress } from "./src/address";
import { ConnectScreen } from "./src/screens/ConnectScreen";
import { StageScreen } from "./src/screens/StageScreen";
import { loadSettings, saveSettings, type Settings } from "./src/settings";
import { C } from "./src/theme";

export default function App() {
  const [fontsLoaded] = useFonts({ Rajdhani_500Medium, Rajdhani_600SemiBold, Rajdhani_700Bold, Fraunces_500Medium, Fraunces_500Medium_Italic });
  const [settings, setSettings] = useState<Settings | null>(null);
  const [changingPc, setChangingPc] = useState(false);

  useEffect(() => { loadSettings().then(setSettings); }, []);

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const ready = fontsLoaded && settings;
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <View style={{ flex: 1, backgroundColor: C.deep }}>
        {ready && (!settings.origin || changingPc ? (
          <ConnectScreen
            initial={settings.origin ? displayAddress(settings.origin) : ""}
            onConnected={(origin) => { update({ origin }); setChangingPc(false); }}
            onCancel={settings.origin ? () => setChangingPc(false) : undefined}
          />
        ) : (
          <StageScreen
            key={settings.origin /* a new PC: a fresh session */}
            settings={settings as Settings & { origin: string }}
            onSettings={update}
            onChangePc={() => setChangingPc(true)}
          />
        ))}
      </View>
    </SafeAreaProvider>
  );
}
