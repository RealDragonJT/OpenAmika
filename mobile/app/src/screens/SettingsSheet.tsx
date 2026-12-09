import Slider from "@react-native-community/slider";
import { Modal, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { displayAddress } from "../address";
import { Icon } from "../icons";
import type { Settings } from "../settings";
import { C, F } from "../theme";

export function SettingsSheet({ open, onClose, settings, onChange, connected, onChangePc }: {
  open: boolean;
  onClose: () => void;
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  connected: boolean;
  onChangePc: () => void;
}) {
  const insets = useSafeAreaInsets();
  const sw = { trackColor: { false: "rgba(255,255,255,0.14)", true: C.primary }, thumbColor: C.pearl };
  return (
    <Modal visible={open} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={s.scrim} onPress={onClose} accessibilityLabel="Close settings" />
      <View style={[s.sheet, { paddingBottom: insets.bottom + 24 }]} accessibilityViewIsModal>
        <View style={s.grab} />
        <View style={s.head}>
          <Text style={s.title} accessibilityRole="header">Settings</Text>
          <Pressable style={s.close} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close settings" hitSlop={6}>
            <Icon name="x" color={C.pearl} />
          </Pressable>
        </View>
        <ScrollView>
          <Text style={s.sec}>Your PC</Text>
          <View style={s.row}>
            <View>
              <Text style={s.rowLabel}>Address</Text>
              <Text style={s.rowSub}>{connected ? "Connected" : "Not connected"}</Text>
            </View>
            <Text style={s.val} numberOfLines={2}>{settings.origin ? displayAddress(settings.origin) : "—"}</Text>
          </View>
          <Pressable onPress={onChangePc} accessibilityRole="button" style={{ paddingVertical: 8 }}>
            <Text style={s.link}>Change PC…</Text>
          </Pressable>

          <Text style={s.sec}>Her voice</Text>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowLabel}>Voice output</Text>
              <Text style={s.rowSub}>She speaks her replies aloud</Text>
            </View>
            <Switch {...sw} value={settings.voiceOutput} onValueChange={(v) => onChange({ voiceOutput: v })} accessibilityLabel="Voice output" />
          </View>
          <View style={[s.row, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={s.rowLabel}>Volume</Text>
            <Slider minimumValue={0} maximumValue={2} step={0.05} value={settings.volume}
              onSlidingComplete={(v) => onChange({ volume: v })}
              minimumTrackTintColor={C.primary} maximumTrackTintColor="rgba(255,255,255,0.2)" thumbTintColor={C.primary}
              accessibilityLabel="Volume" />
          </View>

          <Text style={s.sec}>This phone</Text>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowLabel}>Keep screen on</Text>
              <Text style={s.rowSub}>While she's on</Text>
            </View>
            <Switch {...sw} value={settings.keepAwake} onValueChange={(v) => onChange({ keepAwake: v })} accessibilityLabel="Keep screen on" />
          </View>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowLabel}>Mic starts on</Text>
              <Text style={s.rowSub}>When you open the app</Text>
            </View>
            <Switch {...sw} value={settings.micOnStart} onValueChange={(v) => onChange({ micOnStart: v })} accessibilityLabel="Mic starts on" />
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
  sheet: { position: "absolute", left: 0, right: 0, bottom: 0, maxHeight: "88%", backgroundColor: C.panel, borderTopLeftRadius: 24,
    borderTopRightRadius: 24, borderTopWidth: 1, borderColor: C.lineStrong, paddingHorizontal: 18, paddingTop: 8 },
  grab: { width: 40, height: 5, borderRadius: 3, backgroundColor: C.lineStrong, alignSelf: "center", marginBottom: 10 },
  head: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 },
  title: { fontFamily: F.character, fontSize: 22, color: C.pearl },
  close: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  sec: { fontFamily: F.bodySemi, fontSize: 12, letterSpacing: 1.6, textTransform: "uppercase", color: C.faint, marginTop: 18, marginBottom: 4 },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.line },
  rowLabel: { fontFamily: F.body, fontSize: 16, color: C.pearl },
  rowSub: { fontFamily: F.body, fontSize: 14, color: C.muted },
  val: { fontFamily: F.body, fontSize: 14, color: C.muted, textAlign: "right", flexShrink: 1 },
  link: { fontFamily: F.bodySemi, fontSize: 16, color: C.primary },
});
