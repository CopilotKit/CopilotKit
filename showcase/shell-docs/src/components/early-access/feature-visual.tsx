import type { ReactNode } from "react";
import {
  BadgeCheck,
  CalendarCheck,
  Check,
  FileText,
  Image as ImageIcon,
  List,
  Plane,
  Play,
  ThumbsUp,
} from "lucide-react";
import { cn } from "@/lib/cn";
import type { EarlyAccessChannelId } from "@/lib/early-access/channels";
import type { FeatureVisualKind } from "@/lib/early-access/copy";
import { channelLook } from "./conversation";
import type { ChannelLook } from "./conversation";

// A small picture of one channel feature, in the channel's own look: a
// typing indicator, a tapback, a poll, a rich card. Drawn in HTML and CSS
// with the phone preview's colors (./conversation), so it is an
// illustration, not a capture of a real conversation, and its made-up
// details match the preview's. It is decoration: the card's title and line
// say what it shows, so screen readers skip it.

/** A message bubble: the agent's on the left, the person's on the right. */
function Bubble({
  look,
  mine,
  className,
  children,
}: {
  look: ChannelLook;
  mine?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "w-fit max-w-[85%] px-3 py-1.5",
        mine ? cn("self-end", look.outgoing) : cn("self-start", look.incoming),
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The three dots of "typing", in the agent's bubble. */
function Typing({ look }: { look: ChannelLook }) {
  return (
    <Bubble look={look}>
      <span className="flex h-5 items-center gap-1">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="size-1.5 rounded-full bg-current opacity-50 motion-safe:animate-pulse"
            style={{ animationDelay: `${dot * 200}ms` }}
          />
        ))}
      </span>
    </Bubble>
  );
}

/** A photo's place: a flat tile with a picture glyph. */
function Photo({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "flex items-center justify-center bg-[#c7c7cc] text-white dark:bg-[#3a3a3c] dark:text-[#aeaeb2]",
        className,
      )}
    >
      <ImageIcon className="size-6" />
    </span>
  );
}

/** What a person sends besides text: a photo, a voice note, a file. */
function Media({ look, photo }: { look: ChannelLook; photo: string }) {
  return (
    <>
      <Photo className={cn("h-14 w-20 self-end", photo)} />
      <Bubble look={look} mine className="flex items-center gap-2">
        <Play className="size-4 shrink-0 fill-current" />
        <span className="flex h-5 items-center gap-[3px]">
          {[8, 14, 10, 18, 12, 6, 16, 9, 13, 7, 11, 5].map((height, bar) => (
            <span
              key={bar}
              className="w-[2px] rounded-full bg-current opacity-60"
              style={{ height }}
            />
          ))}
        </span>
        <span className="text-xs opacity-70">0:12</span>
      </Bubble>
      <Bubble look={look} mine className="flex items-center gap-2">
        <FileText className="size-4 shrink-0" />
        receipt.pdf
      </Bubble>
    </>
  );
}

const muted = "text-[#6e6e73] dark:text-[#98989d]";

function IMessageVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  switch (kind) {
    case "typing":
      return (
        <>
          <Bubble look={look} mine>
            Any openings Thursday?
          </Bubble>
          <Typing look={look} />
        </>
      );
    case "reaction":
      return (
        <div className="relative w-fit max-w-[85%] self-start">
          <Bubble look={look} className="max-w-full">
            You&apos;re set for Thursday at 2:00 PM.
          </Bubble>
          {/* The person's tapback, on the bubble's corner. */}
          <span className="absolute -top-3 -right-3 flex size-6 items-center justify-center rounded-full bg-[#0068e0] text-white ring-2 ring-white dark:ring-black">
            <ThumbsUp className="size-3 fill-current" />
          </span>
        </div>
      );
    case "chunks":
      return (
        <>
          <Bubble look={look}>Thursday has two openings.</Bubble>
          <Bubble look={look}>8:30 AM, or 2:00 PM.</Bubble>
          <Typing look={look} />
        </>
      );
    case "media":
      return <Media look={look} photo="rounded-[1.15rem]" />;
    case "poll":
      return (
        <div
          className={cn(
            "flex w-[85%] flex-col gap-2 self-start px-3 py-2.5",
            look.incoming,
          )}
        >
          <span className="font-semibold">Which time works?</span>
          {[
            { label: "Thursday, 8:30 AM", picked: false },
            { label: "Thursday, 2:00 PM", picked: true },
          ].map((option) => (
            <span key={option.label} className="flex items-center gap-2">
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px] border-[#0068e0] dark:border-[#4d9fff]",
                  option.picked &&
                    "bg-[#0068e0] text-white dark:bg-[#4d9fff] dark:text-black",
                )}
              >
                {option.picked ? <Check className="size-2.5" /> : null}
              </span>
              {option.label}
            </span>
          ))}
        </div>
      );
    case "app":
      return (
        <div
          className={cn(
            "flex w-[85%] flex-col self-start px-3 py-2.5",
            look.incoming,
          )}
        >
          <span className={cn("flex items-center gap-1.5 text-xs", muted)}>
            <span className="flex size-4 items-center justify-center rounded-[5px] bg-[#0068e0] text-white">
              <CalendarCheck className="size-2.5" />
            </span>
            Service center
          </span>
          <span className="mt-1.5 font-semibold">Thursday, 2:00 PM</span>
          <span className={muted}>Oil change, with a loaner car</span>
          <span className="mt-2 rounded-full bg-[#0068e0] py-1.5 text-center font-medium text-white">
            Confirm
          </span>
        </div>
      );
    default:
      return null;
  }
}

function WhatsAppVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  const radio =
    "size-4 shrink-0 rounded-full border-[1.5px] border-[#8696a0] dark:border-[#8696a0]";
  switch (kind) {
    case "buttons":
      return (
        <div className="flex w-[80%] flex-col gap-1 self-start">
          <Bubble look={look} className="w-full max-w-full">
            Saturday is open. Want me to move it?
          </Bubble>
          <span className={look.chip}>Move to Saturday</span>
          <span className={look.chip}>Keep Friday</span>
        </div>
      );
    case "list":
      return (
        <div className="flex w-[80%] flex-col gap-1 self-start">
          <Bubble look={look} className="w-full max-w-full">
            Pick a delivery day.
          </Bubble>
          <span
            className={cn(
              look.chip,
              "flex items-center justify-center gap-1.5",
            )}
          >
            <List className="size-3.5" />
            Delivery days
          </span>
          <span
            className={cn(
              "flex flex-col gap-1.5 px-3 py-2",
              look.cardSurface,
              "rounded-lg",
            )}
          >
            {["Friday", "Saturday"].map((day) => (
              <span key={day} className="flex items-center justify-between">
                {day}
                <span className={radio} />
              </span>
            ))}
          </span>
        </div>
      );
    case "media":
      return <Media look={look} photo="rounded-lg" />;
    case "ui":
      return (
        <div
          className={cn(
            "flex w-[80%] flex-col self-start overflow-hidden",
            look.cardSurface,
          )}
        >
          {/* The agent's component, rendered as the message's image. */}
          <span className="m-1 flex flex-col gap-2 rounded-md bg-[#e7f6ee] px-3 py-2.5 text-[#0b4f3a] dark:bg-[#103529] dark:text-[#d1f4e3]">
            <span className="font-semibold">Order 2391</span>
            <span className="flex items-center">
              <span className="size-2 rounded-full bg-current" />
              <span className="h-0.5 flex-1 bg-current" />
              <span className="size-2 rounded-full bg-current" />
              <span className="h-0.5 flex-1 bg-current opacity-30" />
              <span className="size-2 rounded-full bg-current opacity-30" />
            </span>
            <span className="flex justify-between text-[0.6875rem] opacity-80">
              <span>Packed</span>
              <span>Shipped</span>
              <span>Friday</span>
            </span>
          </span>
          <span className="px-3 pt-1 pb-2">Arrives Friday, 9 AM to 1 PM.</span>
          {["Track order", "Change delivery"].map((action) => (
            <span
              key={action}
              className={cn(
                "border-t border-black/10 py-1.5 text-center font-medium dark:border-white/10",
                look.cardAction,
              )}
            >
              {action}
            </span>
          ))}
        </div>
      );
    default:
      return null;
  }
}

function RcsVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  const banner =
    "flex items-center justify-center bg-[#d3e3fd] text-[#0b57d0] dark:bg-[#0842a0] dark:text-[#d3e3fd]";
  const secondary = "text-[#444746] dark:text-[#c4c7c5]";
  const flight = (title: string, body: string, className?: string) => (
    <span
      className={cn(
        "flex flex-col overflow-hidden",
        look.cardSurface,
        className,
      )}
    >
      <span className={cn(banner, "h-10")}>
        <Plane className="size-4" />
      </span>
      <span className="flex flex-col px-3 py-2">
        <span className="font-semibold">{title}</span>
        <span className={secondary}>{body}</span>
      </span>
    </span>
  );
  switch (kind) {
    case "card":
      return (
        <span
          className={cn(
            "flex w-[80%] flex-col self-start overflow-hidden",
            look.cardSurface,
          )}
        >
          <span className={cn(banner, "h-10")}>
            <Plane className="size-4" />
          </span>
          <span className="flex flex-col px-3 pt-2">
            <span className="font-semibold">SFO to DEN, 7:05 AM</span>
            <span className={secondary}>Nonstop. Same fare.</span>
          </span>
          <span className={cn("px-3 py-2 font-medium", look.cardAction)}>
            Switch to this flight
          </span>
        </span>
      );
    case "carousel":
      return (
        // The second card runs off the edge, as a carousel's does.
        <div className="-me-4 flex gap-2 overflow-hidden">
          {flight("7:05 AM", "Nonstop", "w-[58%] shrink-0")}
          {flight("9:40 AM", "Nonstop", "w-[58%] shrink-0")}
        </div>
      );
    case "replies":
      return (
        <>
          <Bubble look={look}>
            You&apos;re on the 7:05 AM. Anything else?
          </Bubble>
          <span className="flex flex-wrap gap-1.5">
            <span className={look.chip}>Send boarding pass</span>
            <span className={look.chip}>That&apos;s all</span>
          </span>
        </>
      );
    case "typing":
      return (
        <>
          <Bubble look={look} mine>
            Any earlier flights tomorrow?
          </Bubble>
          <Typing look={look} />
        </>
      );
    case "sender":
      return (
        <>
          <span className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-full bg-[#0b57d0] text-xs font-semibold text-white dark:bg-[#a8c7fa] dark:text-[#062e6f]">
              T
            </span>
            <span className="flex flex-col leading-tight">
              <span className="flex items-center gap-1 font-semibold">
                Travel desk
                <BadgeCheck className="size-3.5 text-[#0b57d0] dark:text-[#a8c7fa]" />
              </span>
              <span className={cn("text-xs", secondary)}>
                Verified business
              </span>
            </span>
          </span>
          <Bubble look={look}>Hi, this is your travel desk.</Bubble>
        </>
      );
    case "ui":
      return (
        <>
          <span
            className={cn(
              "flex w-[80%] flex-col self-start overflow-hidden",
              look.cardSurface,
            )}
          >
            {/* The agent's component, rendered as the card's image. */}
            <span className="flex items-end justify-between gap-3 bg-[#d3e3fd] px-3 py-2.5 text-[#0b57d0] dark:bg-[#0842a0] dark:text-[#d3e3fd]">
              <span className="flex flex-col leading-tight">
                <span className="text-xs opacity-80">Boarding pass</span>
                <span className="text-base font-semibold">SFO to DEN</span>
                <span className="text-xs">7:05 AM, seat 14C</span>
              </span>
              <span className="flex h-9 items-stretch gap-[2px]">
                {[2, 1, 3, 1, 2, 1, 1, 3, 2, 1].map((width, bar) => (
                  <span key={bar} className="bg-current" style={{ width }} />
                ))}
              </span>
            </span>
            <span className={cn("px-3 py-2", secondary)}>
              Boarding starts 6:25 AM, gate B12.
            </span>
          </span>
          <span className="flex flex-wrap gap-1.5">
            <span className={look.chip}>Add to calendar</span>
            <span className={look.chip}>Choose seat</span>
          </span>
        </>
      );
    default:
      return null;
  }
}

/** The picture over a "Beyond text" card: one feature, in the channel's look. */
export function FeatureVisual({
  channel,
  kind,
}: {
  channel: EarlyAccessChannelId;
  kind: FeatureVisualKind;
}) {
  const look = channelLook(channel);
  const Visual =
    channel === "whatsapp"
      ? WhatsAppVisual
      : channel === "rcs"
        ? RcsVisual
        : IMessageVisual;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex min-h-40 flex-col justify-end gap-1.5 overflow-hidden border-b p-4 pt-6 text-[0.8125rem] leading-snug",
        look.screen,
      )}
    >
      <Visual kind={kind} look={look} />
    </div>
  );
}
