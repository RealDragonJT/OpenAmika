import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, BackHandler, FlatList, Image, KeyboardAvoidingView, PermissionsAndroid, Platform, Pressable,
  StyleSheet, Text, TextInput, View,
} from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { probe } from "../address";
import { Icon } from "../icons";
import type { Settings } from "../settings";
import { STAGE_HTML } from "../stage/stageHtml";
import { C, F } from "../theme";
import { SettingsSheet } from "./SettingsSheet";

type Conn = "offline" | "connecting" | "online";
type Phase = "idle" | "thinking" | "speaking";
type AvatarState = "loading" | "ok" | "no-models" | "failed";
type Line = { id: number; who: "you" | "her" | "sys" | "cue"; text: string; voice?: boolean };
export type Approval = { id: string; kind: "job" | "call"; who: string; text: string; server?: string; job?: string; callId?: string; tool?: string };

const KEEP_AWAKE_TAG = "openamika-stage";
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

export function StageScreen({ settings, onSettings, onChangePc }: {
  settings: Settings & { origin: string };
  onSettings: (patch: Partial<Settings>) => void;
  onChangePc: () => void;
}) {
  const insets = useSafeAreaInsets();
  // react-native-webview 14 types WebView as a FunctionComponent without a ref; at runtime the ref is its instance.
  const web = useRef<{ injectJavaScript: (js: string) => void } | null>(null);
  const [webKey, setWebKey] = useState(0);              // bump = reload the stage page
  const [conn, setConn] = useState<Conn>("offline");
  const [powerWanted, setPowerWanted] = useState(true);
  const [mic, setMic] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [say, setSay] = useState("");
  const [hear, setHear] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [avatar, setAvatar] = useState<AvatarState>("loading");
  const [lost, setLost] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [refused, setRefused] = useState<null | { reason: string }>(null);
  const [chat, setChat] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [toast, setToast] = useState<null | { text: string; error?: boolean }>(null);
  const [draft, setDraft] = useState("");
  const lineId = useRef(0);
  const listRef = useRef<FlatList<Line>>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const powerRef = useRef(powerWanted);
  powerRef.current = powerWanted;

  const cmd = useCallback((c: object) => {
    web.current?.injectJavaScript(`window.oaCmd && window.oaCmd(${JSON.stringify(c)}); true;`);
  }, []);

  const showToast = useCallback((text: string, error?: boolean) => {
    setToast({ text, error });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // ── is the PC there at all? (first load, and whenever the stage says the socket keeps failing) ──
  const checkReach = useCallback(async () => {
    const p = await probe(settingsRef.current.origin);
    setLost(!p.ok);
    return p.ok;
  }, []);
  useEffect(() => { checkReach(); }, [checkReach]);

  // ── keep the screen on while she's on ──
  useEffect(() => {
    const on = settings.keepAwake && powerWanted;
    if (on) activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
    else deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    return () => { deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {}); };
  }, [settings.keepAwake, powerWanted]);

  // ── settings that the session needs to know ──
  useEffect(() => { cmd({ t: "voice", on: settings.voiceOutput }); }, [settings.voiceOutput, cmd]);
  useEffect(() => { cmd({ t: "volume", v: settings.volume }); }, [settings.volume, cmd]);

  // ── Android back: close the sheet, then leave chat, then the normal back ──
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (sheet) { setSheet(false); return true; }
      if (chat) { setChat(false); return true; }
      return false;
    });
    return () => sub.remove();
  }, [sheet, chat]);

  async function micPermission(): Promise<boolean> {
    if (Platform.OS !== "android") return true;
    const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    return res === PermissionsAndroid.RESULTS.GRANTED;
  }

  async function toggleMic() {
    if (mic) { cmd({ t: "mic", on: false }); return; }
    if (!(await micPermission())) { showToast("Microphone permission is off. Allow it in Android settings.", true); return; }
    if (!powerWanted) setPowerWanted(true);
    cmd({ t: "mic", on: true });
  }

  function togglePower() {
    const next = !powerWanted;
    setPowerWanted(next);
    setRefused(null);
    cmd({ t: "power", on: next });
    if (!next) { setSay(""); setHear(""); }
  }

  function addLine(l: Omit<Line, "id">) {
    setLines((prev) => {
      const next = [...prev, { ...l, id: ++lineId.current }];
      return next.length > 200 ? next.slice(next.length - 200) : next;
    });
  }

  function onMessage(e: WebViewMessageEvent) {
    let m: any;
    try { m = JSON.parse(e.nativeEvent.data); } catch { return; }
    switch (m.t) {
      case "loaded": {
        const s = settingsRef.current;
        cmd({ t: "voice", on: s.voiceOutput });
        if (powerRef.current) cmd({ t: "power", on: true });
        if (s.micOnStart) toggleMic();
        break;
      }
      case "avatar":
        setAvatar(m.ok ? "ok" : m.reason === "no-models" ? "no-models" : "failed");
        if (m.ok) cmd({ t: "volume", v: settingsRef.current.volume });
        if (!m.ok && m.reason === "unreachable") checkReach();
        break;
      case "conn":
        setConn(m.state);
        if (m.state === "online") { setLost(false); setRefused(null); }
        break;
      case "lost": checkReach(); break;
      case "refused":
        setRefused({ reason: m.reason });
        setPowerWanted(false);
        break;
      case "mic":
        setMic(!!m.on);
        if (m.error) showToast(m.error === "denied" ? "Microphone permission is off. Allow it in Android settings." : "Mic couldn't start: " + m.error, true);
        break;
      case "phase": setPhase(m.phase); break;
      case "say": setSay(m.text || ""); break;
      case "hear": setHear(m.text || ""); break;
      case "line": addLine({ who: m.who, text: m.text, voice: m.voice }); break;
      case "approvals": setApprovals(Array.isArray(m.items) ? m.items : []); break;
      case "toast": showToast(m.text, m.error); break;
      case "log": console.log(`[stage ${m.level}] ${m.text}`); break;
    }
  }

  async function retry() {
    setRetrying(true);
    const ok = await checkReach();
    setRetrying(false);
    if (ok) {
      setAvatar("loading");
      setConn("offline");
      setWebKey((k) => k + 1);       // reload the stage: scripts and model may never have arrived
    }
  }

  function sendDraft() {
    const t = draft.trim();
    if (!t) return;
    if (conn !== "online") { showToast("Not connected", true); return; }
    cmd({ t: "text", text: t });
    setHear("");
    setDraft("");
  }

  function answer(item: Approval, yes: boolean) {
    cmd({ t: "approve", item, yes });
    setApprovals((prev) => prev.filter((a) => a.id !== item.id));
  }

  const statusText = conn === "offline" ? (refused ? "Busy elsewhere" : "Off")
    : conn === "connecting" ? "Connecting…"
    : phase === "speaking" ? "Speaking" : phase === "thinking" ? "Thinking…" : mic ? "Listening" : "Ready";
  const dotColor = conn === "online" ? (phase === "thinking" ? C.warn : C.ok) : conn === "connecting" ? C.warn : C.faint;
  const approval = approvals[0];

  return (
    <View style={s.root}>
      {/* ── the stage ── */}
      <View style={[s.stage, chat && s.stageChat]}>
        <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
          <Defs>
            <RadialGradient id="glow" cx="50%" cy="38%" rx="80%" ry="55%">
              <Stop offset="0" stopColor="#d8b4e2" stopOpacity={0.2} />
              <Stop offset="0.7" stopColor="#d8b4e2" stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill="#1d0f20" />
          <Rect x="0" y="0" width="100%" height="100%" fill="url(#glow)" />
        </Svg>

        <WebView
          key={webKey}
          ref={web as never}
          style={s.web}
          containerStyle={s.webContainer}
          source={{ html: STAGE_HTML, baseUrl: settings.origin + "/" }}
          originWhitelist={["*"]}
          onMessage={onMessage}
          javaScriptEnabled
          domStorageEnabled
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          mediaCapturePermissionGrantType="grant"
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          overScrollMode="never"
          scrollEnabled={false}
          webviewDebuggingEnabled={__DEV__}
          onRenderProcessGone={() => { setAvatar("loading"); setWebKey((k) => k + 1); }}
          onHttpError={() => checkReach()}
          onError={() => checkReach()}
          testID="stage"
        />

        {avatar !== "ok" && !lost && (
          <View style={s.avatarNote} pointerEvents="none">
            {avatar === "loading" && <ActivityIndicator color={C.primary} />}
            <Text style={s.avatarNoteText}>
              {avatar === "loading" ? "Loading her…"
                : avatar === "no-models" ? "No Live2D model on your PC yet. Her voice and chat still work."
                : "Her model didn't load. Her voice and chat still work."}
            </Text>
          </View>
        )}

        <View style={[s.topbar, { top: insets.top + 6 }]}>
          <View style={s.chip} accessibilityRole="text" accessibilityLabel={`Amika: ${statusText}`}>
            <Image source={require("../../assets/amika-avatar.png")} style={s.chipImg} />
            <Text style={s.chipName}>Amika</Text>
            <Text style={s.chipState}>{statusText}</Text>
            <View style={[s.dot, { backgroundColor: dotColor }]} />
          </View>
          <Pressable style={s.ibtn} onPress={() => setSheet(true)} accessibilityRole="button" accessibilityLabel="Settings" hitSlop={6}>
            <Icon name="gear" color={C.pearl} />
          </Pressable>
        </View>

        {approval && (
          <View style={[s.banner, { top: insets.top + 62 }]} accessibilityRole="alert">
            <Text style={s.bannerWho}>{approval.who} asks · approval{approvals.length > 1 ? ` · ${approvals.length} waiting` : ""}</Text>
            <Text style={s.bannerText}>{approval.text}</Text>
            {approval.tool ? <Text style={s.bannerTool}>{approval.tool}</Text> : null}
            <View style={s.bannerActs}>
              <Pressable style={[s.smallBtn, s.btnPrimary]} onPress={() => answer(approval, true)} accessibilityRole="button">
                <Text style={[s.smallBtnText, { color: C.onPrimary }]}>Approve</Text>
              </Pressable>
              <Pressable style={s.smallBtn} onPress={() => answer(approval, false)} accessibilityRole="button">
                <Text style={s.smallBtnText}>Decline</Text>
              </Pressable>
            </View>
          </View>
        )}

        <View style={[s.caption, chat && { bottom: 10 }]} pointerEvents="none" accessibilityLiveRegion="polite">
          <Text style={[s.say, chat && { fontSize: 16 }]} numberOfLines={chat ? 2 : 4}>{say}</Text>
          {!chat && hear ? <Text style={s.hear} numberOfLines={2}><Text style={{ color: C.faint }}>You: </Text>{hear}</Text> : null}
        </View>

        {phase === "speaking" && conn === "online" && (
          <Pressable style={[s.stopPill, chat ? { right: 12, top: insets.top + 60 } : { alignSelf: "center", bottom: 8 }]}
            onPress={() => { cmd({ t: "stop" }); setSay(""); }} accessibilityRole="button">
            <Icon name="stop" size={16} color={C.pearl} />
            <Text style={s.stopText}>Stop her</Text>
          </Pressable>
        )}
      </View>

      {/* ── talk view: the dock ── */}
      {!chat && (
        <View style={[s.dock, { paddingBottom: insets.bottom + 18 }]}>
          <Pressable style={s.side} onPress={togglePower} accessibilityRole="switch" accessibilityState={{ checked: powerWanted }}
            accessibilityLabel="Power">
            <View style={[s.sideBtn, powerWanted && { borderColor: C.ok }]}>
              <Icon name="power" color={powerWanted ? C.ok : C.pearl} />
            </View>
            <Text style={s.sideLabel}>{powerWanted ? "On" : "Off"}</Text>
          </Pressable>
          <View style={{ alignItems: "center" }}>
            <Pressable style={[s.mic, !mic && s.micOff]} onPress={toggleMic} accessibilityRole="switch"
              accessibilityState={{ checked: mic }} accessibilityLabel="Microphone" testID="mic">
              <Icon name={mic ? "mic" : "micOff"} size={32} strokeWidth={2} color={mic ? C.onPrimary : C.pearl} />
            </Pressable>
            <Text style={s.micLabel}>{mic ? "Listening · tap to mute" : "Tap to talk"}</Text>
          </View>
          <Pressable style={s.side} onPress={() => setChat(true)} accessibilityRole="button" accessibilityLabel="Chat">
            <View style={s.sideBtn}><Icon name="chat" color={C.pearl} /></View>
            <Text style={s.sideLabel}>Chat</Text>
          </Pressable>
        </View>
      )}

      {/* ── chat view ── */}
      {chat && (
        <KeyboardAvoidingView style={s.chatPane} behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={s.chatHead}>
            <Text style={s.chatHeadText}>Conversation</Text>
            <Pressable style={s.headBtn} onPress={() => setChat(false)} accessibilityRole="button" accessibilityLabel="Back to talk view" hitSlop={6}>
              <Icon name="down" color={C.muted} />
            </Pressable>
          </View>
          <FlatList
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 14, paddingTop: 4, gap: 8 }}
            data={lines}
            keyExtractor={(l) => String(l.id)}
            ref={listRef}
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: true })}
            ListEmptyComponent={<Text style={s.empty}>Nothing yet. Say hi.</Text>}
            renderItem={({ item }) => (
              <View style={[s.msg, item.who === "her" ? s.msgHer : item.who === "sys" ? s.msgSys : s.msgYou]}>
                <Text style={[s.msgText, item.who === "her" && { fontFamily: F.character, fontSize: 15.5 }, item.who === "sys" && { color: C.errText }]}>
                  {item.voice ? "🎙 " : ""}{item.who === "cue" ? "Cue: " : ""}{item.text}
                </Text>
              </View>
            )}
          />
          <View style={[s.composer, { paddingBottom: insets.bottom + 10 }]}>
            <Pressable style={[s.composerBtn, mic && { borderColor: C.ok }]} onPress={toggleMic} accessibilityRole="switch"
              accessibilityState={{ checked: mic }} accessibilityLabel="Microphone">
              <Icon name={mic ? "mic" : "micOff"} color={mic ? C.ok : C.pearl} />
            </Pressable>
            <TextInput style={s.composerInput} value={draft} onChangeText={setDraft} placeholder="Type to her…"
              placeholderTextColor={C.faint} maxLength={2000} returnKeyType="send" onSubmitEditing={sendDraft}
              blurOnSubmit={false} accessibilityLabel="Message" testID="message" />
            <Pressable style={[s.composerBtn, s.send, (!draft.trim() || conn !== "online") && { opacity: 0.35 }]}
              onPress={sendDraft} disabled={!draft.trim() || conn !== "online"} accessibilityRole="button" accessibilityLabel="Send" testID="send">
              <Icon name="send" color={C.onPrimary} />
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      )}

      {/* ── she's out of reach / busy elsewhere ── */}
      {lost && (
        <View style={s.overlay} accessibilityViewIsModal>
          <Text style={s.overlayTitle} accessibilityRole="header">Can't reach your PC</Text>
          <Text style={s.overlayText}>Is OpenAmika running and Tailscale on? Trying</Text>
          <Text style={s.overlayCode}>{settings.origin}</Text>
          <Pressable style={[s.btn, s.btnPrimary, retrying && { opacity: 0.6 }]} onPress={retry} disabled={retrying} accessibilityRole="button">
            <Text style={[s.btnText, { color: C.onPrimary }]}>{retrying ? "Trying…" : "Retry"}</Text>
          </Pressable>
          <Pressable style={s.btn} onPress={onChangePc} accessibilityRole="button">
            <Text style={s.btnText}>Change PC</Text>
          </Pressable>
        </View>
      )}
      {!lost && refused && (
        <View style={s.overlay} accessibilityViewIsModal>
          <Text style={s.overlayTitle} accessibilityRole="header">{refused.reason === "pet" ? "She's on your desktop" : "She's talking somewhere else"}</Text>
          <Text style={s.overlayText}>
            {refused.reason === "pet"
              ? "Her desktop window holds the conversation. Close it on the PC, then try again."
              : "OpenAmika is open in a browser tab. Turn it off there, then try again."}
          </Text>
          <Pressable style={[s.btn, s.btnPrimary]} onPress={() => { setRefused(null); setPowerWanted(true); cmd({ t: "power", on: true }); }} accessibilityRole="button">
            <Text style={[s.btnText, { color: C.onPrimary }]}>Try again</Text>
          </Pressable>
        </View>
      )}

      {toast && (
        <View style={[s.toast, toast.error && { borderColor: "rgba(224,86,86,0.5)" }, { bottom: insets.bottom + (chat ? 80 : 150) }]} pointerEvents="none"
          accessibilityLiveRegion="polite">
          <Text style={s.toastText}>{toast.text}</Text>
        </View>
      )}

      <SettingsSheet open={sheet} onClose={() => setSheet(false)} settings={settings} onChange={onSettings}
        connected={conn === "online"} onChangePc={() => { setSheet(false); onChangePc(); }} />
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.deep },
  stage: { flex: 1, overflow: "hidden" },
  stageChat: { flex: 0, height: 300 },
  web: { backgroundColor: "transparent" },
  webContainer: { ...FILL, backgroundColor: "transparent" },
  avatarNote: { ...FILL, alignItems: "center", justifyContent: "center", gap: 10, paddingHorizontal: 40 },
  avatarNoteText: { fontFamily: F.body, fontSize: 15, color: C.muted, textAlign: "center" },
  topbar: { position: "absolute", left: 14, right: 14, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  chip: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: C.glass, borderWidth: 1, borderColor: C.line,
    borderRadius: 999, paddingVertical: 5, paddingLeft: 5, paddingRight: 12 },
  chipImg: { width: 28, height: 28, borderRadius: 14 },
  chipName: { fontFamily: F.bodyBold, fontSize: 16, color: C.pearl },
  chipState: { fontFamily: F.body, fontSize: 14, color: C.muted },
  dot: { width: 8, height: 8, borderRadius: 4 },
  ibtn: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: C.line, backgroundColor: C.glass },
  banner: { position: "absolute", left: 12, right: 12, backgroundColor: "rgba(31,19,32,0.96)", borderWidth: 1, borderColor: C.lineStrong,
    borderRadius: 18, padding: 14, elevation: 6 },
  bannerWho: { fontFamily: F.bodySemi, fontSize: 12, letterSpacing: 1.2, textTransform: "uppercase", color: C.lavender },
  bannerText: { fontFamily: F.body, fontSize: 16, color: C.pearl, marginTop: 4 },
  bannerTool: { fontFamily: Platform.select({ android: "monospace", default: "Courier" }), fontSize: 12, color: C.faint, marginTop: 2 },
  bannerActs: { flexDirection: "row", gap: 8, marginTop: 10 },
  smallBtn: { flex: 1, height: 42, borderRadius: 12, borderWidth: 1, borderColor: C.lineStrong, alignItems: "center", justifyContent: "center" },
  smallBtnText: { fontFamily: F.bodySemi, fontSize: 15, color: C.pearl },
  caption: { position: "absolute", left: 20, right: 20, bottom: 52, alignItems: "center" },
  say: { fontFamily: F.characterItalic, fontSize: 21, lineHeight: 27, color: C.pearl, textAlign: "center",
    textShadowColor: "rgba(0,0,0,0.6)", textShadowRadius: 12, textShadowOffset: { width: 0, height: 2 } },
  hear: { fontFamily: F.body, fontSize: 15, color: C.muted, marginTop: 8, textAlign: "center" },
  stopPill: { position: "absolute", flexDirection: "row", alignItems: "center", gap: 6, height: 36, paddingHorizontal: 14, borderRadius: 999,
    borderWidth: 1, borderColor: C.lineStrong, backgroundColor: C.glass },
  stopText: { fontFamily: F.bodySemi, fontSize: 15, color: C.pearl },
  dock: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 32, paddingTop: 14, backgroundColor: C.deep },
  side: { alignItems: "center", gap: 4, width: 64 },
  sideBtn: { width: 52, height: 52, borderRadius: 26, borderWidth: 1, borderColor: C.line, alignItems: "center", justifyContent: "center", backgroundColor: C.glass },
  sideLabel: { fontFamily: F.body, fontSize: 13, color: C.muted },
  mic: { width: 80, height: 80, borderRadius: 40, backgroundColor: C.primary, alignItems: "center", justifyContent: "center" },
  micOff: { backgroundColor: "rgba(255,255,255,0.08)", borderWidth: 1, borderColor: C.lineStrong },
  micLabel: { fontFamily: F.body, fontSize: 13, color: C.muted, marginTop: 6 },
  chatPane: { flex: 1, backgroundColor: C.deep, borderTopWidth: 1, borderTopColor: C.line },
  chatHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 18, paddingRight: 8, paddingVertical: 4 },
  chatHeadText: { fontFamily: F.bodySemi, fontSize: 13, letterSpacing: 1.3, textTransform: "uppercase", color: C.faint },
  headBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  empty: { fontFamily: F.body, fontSize: 15, color: C.faint, textAlign: "center", marginTop: 20 },
  msg: { maxWidth: "82%", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 16 },
  msgHer: { alignSelf: "flex-start", backgroundColor: C.panel, borderWidth: 1, borderColor: C.line, borderBottomLeftRadius: 6 },
  msgYou: { alignSelf: "flex-end", backgroundColor: C.youBubble, borderBottomRightRadius: 6 },
  msgSys: { alignSelf: "center", backgroundColor: C.errSoft },
  msgText: { fontFamily: F.body, fontSize: 16, color: C.pearl, lineHeight: 21 },
  composer: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingTop: 8, borderTopWidth: 1, borderTopColor: C.line },
  composerBtn: { width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: C.line },
  composerInput: { flex: 1, height: 46, borderRadius: 23, borderWidth: 1, borderColor: C.lineStrong, backgroundColor: "rgba(255,255,255,0.04)",
    paddingHorizontal: 16, fontSize: 16, color: C.pearl, fontFamily: F.body },
  send: { backgroundColor: C.primary, borderColor: "transparent" },
  overlay: { ...FILL, backgroundColor: "rgba(20,9,26,0.92)", justifyContent: "center", paddingHorizontal: 28, gap: 12 },
  overlayTitle: { fontFamily: F.character, fontSize: 26, color: C.pearl, textAlign: "center" },
  overlayText: { fontFamily: F.body, fontSize: 16, color: C.muted, textAlign: "center" },
  overlayCode: { fontFamily: Platform.select({ android: "monospace", default: "Courier" }), fontSize: 13, color: C.pearl, textAlign: "center", marginBottom: 12 },
  btn: { height: 54, borderRadius: 16, borderWidth: 1, borderColor: C.lineStrong, alignItems: "center", justifyContent: "center" },
  btnPrimary: { backgroundColor: C.primary, borderColor: "transparent" },
  btnText: { fontFamily: F.bodySemi, fontSize: 17, color: C.pearl },
  toast: { position: "absolute", left: 24, right: 24, alignItems: "center", backgroundColor: "rgba(31,19,32,0.96)", borderWidth: 1,
    borderColor: C.lineStrong, borderRadius: 14, paddingVertical: 10, paddingHorizontal: 14 },
  toastText: { fontFamily: F.body, fontSize: 15, color: C.pearl, textAlign: "center" },
});
