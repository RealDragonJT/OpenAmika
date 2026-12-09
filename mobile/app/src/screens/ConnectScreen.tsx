import { useState } from "react";
import { ActivityIndicator, Image, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { normalizeAddress, probe } from "../address";
import { C, F } from "../theme";

type Result =
  | { kind: "idle" }
  | { kind: "busy"; origin: string }
  | { kind: "ok"; origin: string }
  | { kind: "err"; title: string; detail: string };

export function ConnectScreen({ initial, onConnected, onCancel }: {
  initial: string;
  onConnected: (origin: string) => void;
  onCancel?: () => void;     // shown when a PC is already saved ("Change PC…")
}) {
  const insets = useSafeAreaInsets();
  const [value, setValue] = useState(initial);
  const [result, setResult] = useState<Result>({ kind: "idle" });
  const busy = result.kind === "busy" || result.kind === "ok";

  async function connect() {
    const n = normalizeAddress(value);
    if (!n.ok) {
      if (n.error === "empty") return;
      if (n.error === "http") {
        setResult({ kind: "err", title: "Plain http won't work",
          detail: "Phones only allow the microphone over https. Run Tailscale_Serve_OpenAmika.bat on your PC and use the address it prints." });
      } else {
        setResult({ kind: "err", title: "That isn't an address", detail: "Something like desk-pc.tail1234.ts.net" });
      }
      return;
    }
    setResult({ kind: "busy", origin: n.origin });
    const p = await probe(n.origin);
    if (p.ok) {
      setResult({ kind: "ok", origin: n.origin });
      setTimeout(() => onConnected(n.origin), 450);
    } else if (p.error === "not-openamika") {
      setResult({ kind: "err", title: `Something answered at ${n.origin}, but it isn't OpenAmika`,
        detail: "Check the port: Tailscale Serve for OpenAmika uses 8447." });
    } else {
      setResult({ kind: "err", title: `Nothing answered at ${n.origin}`,
        detail: "Is OpenAmika running on your PC, and is Tailscale on on this phone?" });
    }
  }

  return (
    <KeyboardAvoidingView style={[s.root, { paddingTop: insets.top, paddingBottom: insets.bottom + 20 }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={s.hero}>
        <Image source={require("../../assets/amika-avatar.png")} style={s.avatar} />
        <Text style={s.h1} accessibilityRole="header">Find Amika</Text>
        <Text style={s.sub}>She runs on your PC. Enter its Tailscale address and the app remembers it.</Text>
      </View>

      <Text style={s.label} nativeID="addrLabel">PC address</Text>
      <TextInput
        style={s.input}
        value={value}
        onChangeText={(t) => { setValue(t); if (!busy) setResult({ kind: "idle" }); }}
        placeholder="desk-pc.tail1234.ts.net"
        placeholderTextColor={C.faint}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        returnKeyType="go"
        editable={!busy}
        onSubmitEditing={connect}
        accessibilityLabelledBy="addrLabel"
        testID="address"
      />
      <Text style={s.hint}>Shown by Tailscale_Serve_OpenAmika.bat on your PC</Text>

      <View style={[s.result, result.kind === "err" && s.resultErr, result.kind === "ok" && s.resultOk,
        result.kind === "idle" && { opacity: 0 }]} accessibilityLiveRegion="polite">
        {result.kind === "busy" && (<>
          <ActivityIndicator color={C.primary} size="small" />
          <Text style={s.resultText}>Checking {result.origin}…</Text>
        </>)}
        {result.kind === "ok" && (
          <View><Text style={s.resultTitle}>Found her</Text><Text style={s.resultDetail}>{result.origin}</Text></View>
        )}
        {result.kind === "err" && (
          <View style={{ flex: 1 }}>
            <Text style={[s.resultTitle, { color: C.errText }]}>{result.title}</Text>
            <Text style={s.resultDetail}>{result.detail}</Text>
          </View>
        )}
      </View>

      <View style={{ flex: 1 }} />
      <Pressable style={({ pressed }) => [s.btn, s.btnPrimary, (!value.trim() || busy) && s.btnDisabled, pressed && { opacity: 0.85 }]}
        onPress={connect} disabled={!value.trim() || busy} accessibilityRole="button" testID="connect">
        <Text style={[s.btnText, { color: C.onPrimary }]}>Connect</Text>
      </Pressable>
      {onCancel && (
        <Pressable style={({ pressed }) => [s.btn, { marginTop: 10 }, pressed && { opacity: 0.85 }]} onPress={onCancel} accessibilityRole="button">
          <Text style={s.btnText}>Cancel</Text>
        </Pressable>
      )}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.deep, paddingHorizontal: 24 },
  hero: { alignItems: "center", marginTop: 48, gap: 10 },
  avatar: { width: 96, height: 96, borderRadius: 48, borderWidth: 1, borderColor: C.lineStrong },
  h1: { fontFamily: F.character, fontSize: 30, color: C.pearl, marginTop: 6 },
  sub: { fontFamily: F.body, fontSize: 16, color: C.muted, textAlign: "center", maxWidth: 300, lineHeight: 22 },
  label: { fontFamily: F.bodySemi, fontSize: 13, letterSpacing: 1.3, textTransform: "uppercase", color: C.faint, marginTop: 36, marginBottom: 6 },
  input: { height: 52, borderRadius: 14, borderWidth: 1, borderColor: C.lineStrong, backgroundColor: "rgba(255,255,255,0.04)",
    paddingHorizontal: 16, fontSize: 17, color: C.pearl, fontFamily: F.body },
  hint: { fontFamily: F.body, fontSize: 14, color: C.faint, marginTop: 6 },
  result: { minHeight: 64, marginTop: 14, borderRadius: 14, padding: 12, flexDirection: "row", gap: 10, alignItems: "flex-start" },
  resultErr: { backgroundColor: C.errSoft, borderWidth: 1, borderColor: "rgba(224,86,86,0.35)" },
  resultOk: { backgroundColor: C.okSoft, borderWidth: 1, borderColor: "rgba(67,181,129,0.35)" },
  resultText: { fontFamily: F.body, fontSize: 15, color: C.muted, flex: 1 },
  resultTitle: { fontFamily: F.bodySemi, fontSize: 15, color: C.pearl },
  resultDetail: { fontFamily: F.body, fontSize: 14, color: C.muted, marginTop: 2 },
  btn: { height: 54, borderRadius: 16, borderWidth: 1, borderColor: C.lineStrong, alignItems: "center", justifyContent: "center" },
  btnPrimary: { backgroundColor: C.primary, borderColor: "transparent" },
  btnDisabled: { opacity: 0.45 },
  btnText: { fontFamily: F.bodySemi, fontSize: 17, color: C.pearl },
});
