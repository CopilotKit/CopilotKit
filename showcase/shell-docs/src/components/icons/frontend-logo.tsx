import type React from "react";
import { BiLogoMicrosoftTeams } from "react-icons/bi";
import {
  SiAngular,
  SiFlutter,
  SiGooglemessages,
  SiImessage,
  SiReact,
  SiVuedotjs,
  SiWhatsapp,
} from "react-icons/si";
import { TbBrandReactNative } from "react-icons/tb";
import type { FrontendId } from "@/lib/frontends";
import { SmsGlyph } from "./glyphs";

// Brand marks for each frontend (copied from shell-docs' frontend-logo.tsx),
// and for the early-access channels. SMS has no brand, so it takes a solid
// chat glyph from the wayfinding set (./glyphs) in the text color around it.

type BrandIcon = React.ComponentType<{
  "aria-hidden"?: boolean;
  className?: string;
  color?: string;
  focusable?: boolean | "false";
  size?: number | string;
  title?: string;
}>;

function SlackColorLogo({
  className,
  size = 18,
}: {
  "aria-hidden"?: boolean;
  className?: string;
  focusable?: boolean | "false";
  size?: number | string;
  title?: string;
}) {
  return (
    <svg
      aria-hidden={true}
      className={className}
      focusable={false}
      height={size}
      role="img"
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        fill="#E01E5A"
        d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52z"
      />
      <path
        fill="#E01E5A"
        d="M6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"
      />
      <path
        fill="#36C5F0"
        d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834z"
      />
      <path
        fill="#36C5F0"
        d="M8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"
      />
      <path
        fill="#2EB67D"
        d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834z"
      />
      <path
        fill="#2EB67D"
        d="M17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"
      />
      <path
        fill="#ECB22E"
        d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52z"
      />
      <path
        fill="#ECB22E"
        d="M15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"
      />
    </svg>
  );
}

const FRONTEND_ICONS: Record<
  FrontendId,
  /** `ink`: no brand mark, so on a card the glyph takes the accent. */
  { Icon: BrandIcon; color: string; ink?: true }
> = {
  react: { Icon: SiReact, color: "#61DAFB" },
  vue: { Icon: SiVuedotjs, color: "#4FC08D" },
  "react-native": { Icon: TbBrandReactNative, color: "#61DAFB" },
  flutter: { Icon: SiFlutter, color: "#02569B" },
  angular: { Icon: SiAngular, color: "#DD0031" },
  slack: { Icon: SlackColorLogo, color: "currentColor" },
  teams: { Icon: BiLogoMicrosoftTeams, color: "#6264A7" },
  imessage: { Icon: SiImessage, color: "#34DA50" },
  whatsapp: { Icon: SiWhatsapp, color: "#25D366" },
  sms: { Icon: SmsGlyph, color: "currentColor", ink: true },
  rcs: { Icon: SiGooglemessages, color: "#1A73E8" },
};

/**
 * How a card draws the frontend's glyph (`LinkCard`'s `glyph`): a brand mark
 * in its own colors, or, for a frontend with no brand mark (SMS), the solid
 * glyph in the accent.
 */
// react-doctor-disable-next-line react-doctor/only-export-components -- the glyph kind sits next to the logo table it reads
export function frontendGlyph(icon: FrontendId): "ink" | "logo" {
  return FRONTEND_ICONS[icon].ink ? "ink" : "logo";
}

export function FrontendLogo({
  icon,
  size = 18,
  className,
}: {
  icon: FrontendId;
  size?: number;
  className?: string;
}) {
  const { Icon, color } = FRONTEND_ICONS[icon];
  return (
    <Icon
      aria-hidden={true}
      className={className}
      color={color}
      focusable={false}
      size={size}
      title=""
    />
  );
}
