import Svg, { Circle, Path, Rect } from "react-native-svg";

// The Use page's icon set (ui/use.html), stroked line icons.
export type IconName = "mic" | "micOff" | "power" | "chat" | "gear" | "stop" | "send" | "down" | "x";

export function Icon({ name, size = 22, color, strokeWidth = 1.8 }: { name: IconName; size?: number; color: string; strokeWidth?: number }) {
  const p = { stroke: color, strokeWidth, fill: "none", strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      {name === "mic" && (<>
        <Rect x={9} y={2} width={6} height={12} rx={3} {...p} />
        <Path d="M19 11a7 7 0 0 1-14 0M12 18v4" {...p} />
      </>)}
      {name === "micOff" && (<>
        <Path d="m3 3 18 18" {...p} />
        <Path d="M9 9v2a3 3 0 0 0 5 2.2" {...p} />
        <Path d="M15 9.3V6a3 3 0 0 0-5.7-1.3" {...p} />
        <Path d="M19 11a7 7 0 0 1-1 3.5M5 11a7 7 0 0 0 11 5.7M12 18v4" {...p} />
      </>)}
      {name === "power" && (<>
        <Path d="M12 2v10" {...p} />
        <Path d="M18.4 6.6a9 9 0 1 1-12.8 0" {...p} />
      </>)}
      {name === "chat" && <Path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" {...p} />}
      {name === "gear" && (<>
        <Circle cx={12} cy={12} r={3} {...p} />
        <Path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" {...p} />
      </>)}
      {name === "stop" && <Rect x={6} y={6} width={12} height={12} rx={2} {...p} />}
      {name === "send" && (<>
        <Path d="M5 12h14" {...p} />
        <Path d="m13 6 6 6-6 6" {...p} />
      </>)}
      {name === "down" && <Path d="m6 9 6 6 6-6" {...p} />}
      {name === "x" && <Path d="M18 6 6 18M6 6l12 12" {...p} />}
    </Svg>
  );
}
