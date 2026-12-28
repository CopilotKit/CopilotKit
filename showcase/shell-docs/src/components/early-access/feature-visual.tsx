import type { ReactNode } from "react";
import {
  CalendarPlus,
  Check,
  CheckCheck,
  Globe,
  Mic,
  Phone,
  Plane,
  Play,
  QrCode,
  Signal,
  UserRound,
  WifiOff,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import type { EarlyAccessChannelId } from "@/lib/early-access/channels";
import type { FeatureVisualKind } from "@/lib/early-access/copy";
import {
  BubbleTail,
  RcsCard,
  VerifiedSeal,
  WhatsAppInteractive,
  channelLook,
} from "./conversation";
import type { ChannelLook } from "./conversation";

// A small picture of one channel feature, drawn in HTML and CSS to match the
// platform's own screenshots: Apple's support and newsroom images of Messages
// (iOS 26, for iMessage and for SMS), Meta's Cloud API docs for WhatsApp,
// and Google's RCS Business Messaging docs for Google Messages. Redraw one only against a reference
// image, never from memory. They are illustrations with made-up details that
// match the phone preview's (./conversation), not captures of a real
// conversation. They are decoration: the card's title and line say what each
// shows, so screen readers skip them.

/** A message bubble: the agent's on the left, the person's on the right. */
function Bubble({
  look,
  mine,
  tail,
  className,
  children,
}: {
  look: ChannelLook;
  mine?: boolean;
  /** The last bubble of a run carries the channel's tail, where it has one. */
  tail?: boolean;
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
      {tail && look.tail ? (
        <BubbleTail
          shape={look.tail.shape}
          mine={mine}
          className={mine ? look.tail.outgoing : look.tail.incoming}
        />
      ) : null}
    </div>
  );
}

/**
 * A photo's place: a flat drawing of a sky, a sun and two hills, since a
 * photo in a chat is a picture and not a glyph on a tile.
 */
function Photo({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "relative block overflow-hidden bg-[#9ecbf5] dark:bg-[#3b6a99]",
        className,
      )}
    >
      <span className="absolute top-[16%] right-[16%] aspect-square h-[26%] rounded-full bg-[#fff3c4] dark:bg-[#f2dd9a]" />
      <span className="absolute -bottom-[55%] -left-[20%] h-full w-[85%] rounded-[50%] bg-[#5aa469] dark:bg-[#3f7a4c]" />
      <span className="absolute -right-[25%] -bottom-[65%] h-full w-[90%] rounded-[50%] bg-[#3f8a54] dark:bg-[#2f6640]" />
    </span>
  );
}

/**
 * Messages' typing bubble: three grey dots, and in place of the tail two
 * small circles trailing off its bottom corner.
 */
function AppleTyping({ look }: { look: ChannelLook }) {
  const fill = "bg-[#e9e9eb] dark:bg-[#262628]";
  return (
    <div className="relative mb-1.5 ml-1.5 w-fit self-start">
      <span
        className={cn(
          "absolute -bottom-0.5 -left-0.5 size-3 rounded-full",
          fill,
        )}
      />
      <span
        className={cn("absolute -bottom-2 -left-2 size-1.5 rounded-full", fill)}
      />
      <span
        className={cn(
          "relative flex h-8 w-14 items-center justify-center gap-1",
          look.incoming,
        )}
      >
        {["bg-[#ababad]", "bg-[#808080]", "bg-[#ababad]"].map((dot, index) => (
          <span
            key={index}
            className={cn("size-2 rounded-full motion-safe:animate-pulse", dot)}
            style={{ animationDelay: `${index * 200}ms` }}
          />
        ))}
      </span>
    </div>
  );
}

/** Rows 12 to 15 of a cabin: free, taken, and the chosen seat. */
const SEAT_ROWS = [12, 13, 14, 15];
const SEAT_LETTERS = ["A", "B", "C", "", "D", "E", "F"];
const SEATS_TAKEN = new Set(["12A", "12B", "13D", "13E", "13F", "14A", "15C"]);
const SEAT_CHOSEN = "14C";

/** A seat map: a block of seats on each side of the aisle, one seat chosen. */
function SeatMap() {
  return (
    <span className="flex flex-col gap-1 rounded-xl bg-white px-2.5 py-2 dark:bg-[#1c1c1e]">
      <span className="flex items-center gap-1 text-[0.5625rem] leading-none text-[#8e8e93]">
        <span className="w-4" />
        {SEAT_LETTERS.map((letter, column) => (
          <span key={column} className="flex-1 text-center">
            {letter}
          </span>
        ))}
      </span>
      {SEAT_ROWS.map((row) => (
        <span key={row} className="flex items-center gap-1">
          <span className="w-4 text-[0.5625rem] leading-none text-[#8e8e93]">
            {row}
          </span>
          {SEAT_LETTERS.map((letter, column) => {
            const seat = `${row}${letter}`;
            return (
              <span
                key={column}
                className={cn(
                  "flex h-4 flex-1 items-center justify-center rounded-[5px] rounded-t-lg",
                  letter === ""
                    ? ""
                    : seat === SEAT_CHOSEN
                      ? "bg-[#0068e0] text-white"
                      : SEATS_TAKEN.has(seat)
                        ? "bg-[#d1d1d6] dark:bg-[#48484a]"
                        : "bg-[#bcd3ff] dark:bg-[#27406b]",
                )}
              >
                {seat === SEAT_CHOSEN ? (
                  <Check className="size-2.5" strokeWidth={3} />
                ) : null}
              </span>
            );
          })}
        </span>
      ))}
    </span>
  );
}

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
          <Bubble look={look} mine tail>
            Any openings Thursday?
          </Bubble>
          <AppleTyping look={look} />
        </>
      );
    case "reaction":
      return (
        // The person's tapback: a round blue badge on the bubble's top
        // corner, with two small circles trailing from it.
        <div className="relative mt-5 me-6 w-fit max-w-[82%] self-start">
          <Bubble look={look} tail className="max-w-full">
            You&apos;re set for Thursday at 2:00 PM.
          </Bubble>
          <span className="absolute -top-5 -right-5 flex size-8 items-center justify-center rounded-full bg-[#0a8fff] text-base leading-none">
            👍
          </span>
          <span className="absolute top-1 -right-[1.375rem] size-2.5 rounded-full bg-[#0a8fff]" />
          <span className="absolute top-3.5 -right-6 size-1 rounded-full bg-[#0a8fff]" />
        </div>
      );
    case "chunks":
      return (
        <>
          <Bubble look={look}>Thursday has two openings.</Bubble>
          <Bubble look={look} tail>
            8:30 AM, or 2:00 PM.
          </Bubble>
          <AppleTyping look={look} />
        </>
      );
    case "media":
      return (
        <>
          {/* A photo stands alone, with no bubble around it. */}
          <Photo className="h-20 w-28 self-end rounded-[1.1rem]" />
          {/* A voice message: a white play button, the waveform, its length. */}
          <Bubble look={look} mine className="flex items-center gap-2 py-2">
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-white">
              <Play className="size-2.5 translate-x-px fill-[#0068e0] text-[#0068e0]" />
            </span>
            <span className="flex h-5 items-center gap-[1.5px]">
              {[
                1, 1, 1, 1, 4, 8, 12, 16, 12, 14, 16, 14, 16, 12, 14, 10, 12, 8,
                6, 4, 1, 1, 1, 1,
              ].map((height, bar) => (
                <span
                  key={bar}
                  className="w-[1.5px] rounded-full bg-white"
                  style={{ height }}
                />
              ))}
            </span>
            <span className="text-xs text-white/75">00:12</span>
          </Bubble>
          {/* A file: a grey bubble with its type, name and size. */}
          <div
            className={cn(
              "flex w-fit max-w-[85%] items-center gap-2 self-end px-2.5 py-2",
              look.incoming,
            )}
          >
            <span className="flex h-8 w-6 shrink-0 items-end justify-center rounded-[3px] bg-white pb-1 text-[0.5rem] font-semibold text-[#6e6e73] shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
              PDF
            </span>
            <span className="flex min-w-0 flex-col leading-tight">
              <span className="truncate font-medium">receipt.pdf</span>
              <span className="text-xs text-[#6e6e73] dark:text-[#98989d]">
                PDF Document · 84 KB
              </span>
            </span>
            {look.tail ? (
              <BubbleTail
                shape={look.tail.shape}
                mine
                className={look.tail.incoming}
              />
            ) : null}
          </div>
        </>
      );
    case "poll": {
      // A poll has no card and no title: the question is an ordinary bubble,
      // and each choice is its own orange capsule at the far edge. The chosen
      // one turns solid, with its voters' pictures where the ring was.
      const capsule =
        "flex w-fit items-center gap-3 self-end rounded-full py-1.5 ps-3.5 pe-2 font-semibold";
      return (
        <>
          <Bubble look={look} tail className="mb-0.5">
            Which time works?
          </Bubble>
          <span
            className={cn(
              capsule,
              "bg-[#fef2df] text-[#ff9d19] dark:bg-[#4c4c4c] dark:text-[#ffb141]",
            )}
          >
            Thursday, 8:30 AM
            <span className="size-5 shrink-0 rounded-full border-2 border-[#ffa225]" />
          </span>
          <span className={cn(capsule, "bg-[#ffbd61] text-white")}>
            Thursday, 2:00 PM
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[#9aa3c8] text-white">
              <UserRound className="size-3 fill-current" />
            </span>
          </span>
          <span className="self-end pe-2 text-[0.6875rem] font-semibold text-[#ffb146]">
            Add Choice
          </span>
        </>
      );
    }
    case "app": {
      // An iMessage app in the thread: an airline's seat picker as a live
      // card between two ordinary messages, showing the seat just chosen.
      // A bubble takes simple taps; a whole cabin would open in the app's
      // panel. The person has the app's Messages extension installed (the
      // business's, or a host app's). The airline is made up.
      const quiet = "text-[#6e6e73] dark:text-[#98989d]";
      return (
        <>
          <Bubble look={look} mine tail>
            An aisle seat, please.
          </Bubble>
          <div
            className={cn(
              "mt-1 flex w-[88%] flex-col gap-2 self-start p-2",
              look.incoming,
            )}
          >
            <span className="flex items-center gap-1.5 px-1 pt-0.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-[#12305c] text-white">
                <Plane className="size-3 fill-current" />
              </span>
              <span className="font-semibold">Skyline Air</span>
              <span className={cn("ms-auto text-xs", quiet)}>
                SFO to DEN · 7:05 AM
              </span>
            </span>
            <SeatMap />
            <span className="flex items-center gap-2 px-1 pb-0.5">
              <span className="flex flex-col leading-tight">
                <span className="font-semibold">Seat 14C</span>
                <span className="flex items-center gap-0.5 text-xs font-medium text-[#1d7f39] dark:text-[#30d158]">
                  <Check className="size-3" strokeWidth={3} />
                  Confirmed
                </span>
              </span>
              <span className="ms-auto rounded-full bg-white px-3.5 py-1 font-medium text-[#0068e0] dark:bg-[#3a3a3c] dark:text-[#4d9fff]">
                Change
              </span>
            </span>
          </div>
          <Bubble look={look} tail>
            You&apos;re in 14C. Boarding pass sent.
          </Bubble>
        </>
      );
    }
    default:
      return null;
  }
}

/** The line Messages sets over a thread of plain texts. */
function SmsThreadLabel() {
  return (
    <span className="mb-1 self-center text-center text-[0.625rem] leading-tight text-[#6e6e73] dark:text-[#8e8e93]">
      Text Message • SMS
      <br />
      <span className="font-semibold">Today</span> 9:41 AM
    </span>
  );
}

function SmsVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  switch (kind) {
    case "phone":
      return (
        // The same text on a basic phone: a small one-color screen with its
        // two soft keys.
        <div className="flex w-[72%] flex-col gap-1.5 self-center rounded-xl border-4 border-[#3a3a3c] bg-[#c9d3b5] px-2.5 py-2 text-[#1c2710] dark:border-[#5b5b60]">
          <span className="flex items-center justify-between text-[0.625rem] leading-none">
            <Signal className="size-3" />
            Message 1 of 1
          </span>
          <span className="leading-snug">
            Dispatch: Next job 2:30 PM at 9 Birch Ave. Gate code 2741.
          </span>
          <span className="flex items-center justify-between text-[0.625rem] leading-none font-semibold">
            <span>Reply</span>
            <span>Back</span>
          </span>
        </div>
      );
    case "thread":
      return (
        // A thread in the phone's own Messages app: nothing was installed.
        <>
          <SmsThreadLabel />
          <Bubble look={look} mine tail>
            Is my technician on the way?
          </Bubble>
          <Bubble look={look} tail>
            Yes. Sam arrives at 2:30 PM.
          </Bubble>
        </>
      );
    case "signal":
      return (
        // Signal bars and no internet: the text still goes out and back.
        <>
          <span className="mb-1 flex items-center gap-1.5 self-center rounded-full bg-black/5 px-2.5 py-1 text-[0.625rem] leading-none text-[#6e6e73] dark:bg-white/10 dark:text-[#98989d]">
            <Signal className="size-3" />
            <WifiOff className="size-3" />
            No internet connection
          </span>
          <Bubble look={look} mine tail>
            Running 20 min late
          </Bubble>
          <Bubble look={look} tail>
            Got it. I told the customer.
          </Bubble>
        </>
      );
    case "menu":
      return (
        // No buttons in a text: the agent offers numbered choices in words.
        <>
          <Bubble look={look} tail>
            Thursday at 8:30 AM or 2:00 PM? Reply 1 or 2.
          </Bubble>
          <Bubble look={look} mine tail>
            2
          </Bubble>
          <Bubble look={look} tail>
            Booked: Thursday, 2:00 PM.
          </Bubble>
        </>
      );
    default:
      return null;
  }
}

/** A small time, as WhatsApp sets one in the corner of every bubble. */
function Stamp({
  look,
  ticks,
  className,
}: {
  look: ChannelLook;
  /** The double tick of a message the customer sent. */
  ticks?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-0.5 text-[0.625rem] leading-none",
        look.stamps,
        className,
      )}
    >
      9:41 AM
      {ticks ? <CheckCheck className="size-3 text-[#53bdeb]" /> : null}
    </span>
  );
}

function WhatsAppVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  const grey = "text-[#667781] dark:text-[#8696a0]";
  const tail = look.tail ? (
    <BubbleTail mine className={look.tail.outgoing} />
  ) : null;
  switch (kind) {
    case "buttons":
      return (
        <WhatsAppInteractive
          look={look}
          time="9:41 AM"
          buttons={["Move to Saturday", "Keep Friday"]}
        >
          Saturday is open. Want me to move it?
        </WhatsAppInteractive>
      );
    case "list":
      return (
        // A list message opens a sheet over the dimmed chat; a tap on a row
        // sends it. The sheet has no radio circles and no send button.
        <>
          <WhatsAppInteractive
            look={look}
            time="9:41 AM"
            buttons={["Delivery days"]}
            buttonKind="list"
            label="List button"
          >
            Pick a delivery day.
          </WhatsAppInteractive>
          <span className="absolute inset-0 bg-black/30" />
          <div className="relative -mx-4 -mb-4 flex flex-col rounded-t-2xl bg-white px-4 pt-3 pb-2 text-[#111b21] dark:bg-[#1f2c34] dark:text-[#e9edef]">
            <span className="relative text-center font-semibold">
              Delivery days
              <span className="absolute top-1/2 right-0 flex size-5 -translate-y-1/2 items-center justify-center rounded-full bg-black/5 dark:bg-white/10">
                <X className={cn("size-3", grey)} />
              </span>
            </span>
            {[
              { title: "Friday", description: "9 AM to 1 PM" },
              { title: "Saturday", description: "10 AM to 2 PM" },
            ].map((row) => (
              <span
                key={row.title}
                className="flex flex-col border-b border-black/10 py-1.5 leading-tight dark:border-white/10"
              >
                {row.title}
                <span className={cn("text-xs", grey)}>{row.description}</span>
              </span>
            ))}
            <span className={cn("pt-1.5 text-center text-xs", grey)}>
              Tap an item to select it
            </span>
          </div>
        </>
      );
    case "media":
      return (
        <>
          {/* A photo: inset in the bubble, the time over its corner. */}
          <div className={cn("w-28 self-end p-[3px]", look.outgoing)}>
            <span className="relative block">
              <Photo className="h-16 w-full rounded-[0.85rem]" />
              <Stamp
                look={look}
                ticks
                className="absolute right-1.5 bottom-1 text-white dark:text-white"
              />
            </span>
          </div>
          {/* A voice message: the sender's picture with a microphone, play,
              the waveform from its seek dot, and the length under it. */}
          <div
            className={cn(
              "flex w-[78%] items-center gap-2 self-end py-1.5 ps-1.5 pe-2.5",
              look.outgoing,
            )}
          >
            <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-[#dfe5e7] text-xs font-semibold text-[#54656f]">
              A
              <Mic className="absolute -right-1 -bottom-0.5 size-3 text-[#8696a0]" />
            </span>
            <Play className="size-4 shrink-0 fill-current text-[#667781] dark:text-[#aebac1]" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex h-4 items-center gap-[2px] text-[#8696a0]">
                <span className="size-2 shrink-0 rounded-full bg-[#53bdeb]" />
                {[3, 3, 8, 12, 6, 3, 10, 14, 8, 3, 3, 9, 12, 5, 3, 7].map(
                  (height, bar) => (
                    <span
                      key={bar}
                      className="w-[2px] shrink-0 rounded-full bg-current"
                      style={{ height }}
                    />
                  ),
                )}
              </span>
              <span className="flex items-center justify-between">
                <span className={cn("text-[0.625rem] leading-none", grey)}>
                  0:12
                </span>
                <Stamp look={look} ticks />
              </span>
            </span>
          </div>
          {/* A document: a panel with its type, name and size. */}
          <div className={cn("w-[78%] self-end p-[3px]", look.outgoing)}>
            <span className="flex items-center gap-2 rounded-[0.85rem] bg-black/5 px-2 py-1.5 dark:bg-black/20">
              <span className="flex h-7 w-6 shrink-0 items-center justify-center rounded-[3px] bg-white text-[0.5rem] font-semibold text-[#667781] shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                PDF
              </span>
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate">receipt.pdf</span>
                <span className={cn("text-[0.625rem]", grey)}>84 KB • PDF</span>
              </span>
            </span>
            <span className="flex justify-end px-1.5 pt-1 pb-0.5">
              <Stamp look={look} ticks />
            </span>
            {tail}
          </div>
        </>
      );
    case "ui":
      return (
        // One interactive message: the agent's component, rendered as the
        // message's image header, over its text and reply buttons.
        <WhatsAppInteractive
          look={look}
          time="9:41 AM"
          buttons={["Track order", "Change delivery"]}
          header={
            <span className="flex flex-col gap-2 bg-[#e7f6ee] px-3 py-2.5 text-[#0b4f3a] dark:bg-[#103529] dark:text-[#d1f4e3]">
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
          }
        >
          Arrives Friday, 9 AM to 1 PM.
        </WhatsAppInteractive>
      );
    default:
      return null;
  }
}

/** A card's picture: a flat drawing of a plane in the sky. */
function FlightPhoto({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden bg-[#8fc1f3] text-white dark:bg-[#2f5f93]",
        className,
      )}
    >
      <span className="absolute top-2 left-3 h-2 w-8 rounded-full bg-white/70" />
      <span className="absolute right-4 bottom-2 h-2.5 w-10 rounded-full bg-white/70" />
      <Plane className="relative size-5 fill-current" />
    </span>
  );
}

function RcsVisual({
  kind,
  look,
}: {
  kind: FeatureVisualKind;
  look: ChannelLook;
}) {
  const secondary = "text-[#444746] dark:text-[#c4c7c5]";
  switch (kind) {
    case "card":
      return (
        // The whole anatomy: a picture, a title, a line, and two rows (a
        // reply, and an action with its glyph).
        <RcsCard
          look={look}
          media={<FlightPhoto className="h-16" />}
          title="SFO to DEN, 7:05 AM"
          body="Nonstop. Same fare as your ticket."
          actions={[
            "Switch to this flight",
            {
              label: "Call the travel desk",
              icon: <Phone className="size-3.5" />,
            },
          ]}
        />
      );
    case "carousel":
      return (
        // Narrow cards in a row; the last one runs off the screen's edge.
        <div className="-me-4 flex items-stretch gap-2 overflow-hidden">
          {[
            { time: "7:05 AM", fare: "Same fare" },
            { time: "9:40 AM", fare: "$40 more" },
            { time: "12:15 PM", fare: "$25 less" },
          ].map((flight) => (
            <RcsCard
              key={flight.time}
              look={look}
              className="w-[44%] shrink-0"
              media={<FlightPhoto className="h-10" />}
              title={flight.time}
              body={flight.fare}
              actions={["Switch"]}
            />
          ))}
        </div>
      );
    case "replies":
      return (
        <>
          <Bubble look={look}>
            You&apos;re on the 7:05 AM. Anything else?
          </Bubble>
          {/* Suggestion chips sit under the message, at the far edge. */}
          <span className="flex flex-wrap justify-end gap-1.5 pt-0.5">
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
          {/* Three dots, light to dark, in a pill. */}
          <span
            className={cn(
              "flex h-8 w-14 items-center justify-center gap-1 self-start",
              look.incoming,
            )}
          >
            {["bg-[#abafb1]", "bg-[#666a6a]", "bg-[#444746]"].map(
              (dot, index) => (
                <span
                  key={index}
                  className={cn(
                    "size-1.5 rounded-full motion-safe:animate-pulse",
                    dot,
                  )}
                  style={{ animationDelay: `${index * 200}ms` }}
                />
              ),
            )}
          </span>
        </>
      );
    case "sender":
      return (
        // The top of a verified business's conversation: its logo, its name
        // with the verified seal, and its own line, on a blue-grey band over
        // the white sheet of the conversation.
        <>
          <div className="-mx-4 -mt-6 flex flex-1 flex-col items-center justify-end gap-1 bg-[#f0f4f9] pt-4 pb-6 dark:bg-[#1e1f20]">
            <span className="flex size-10 items-center justify-center rounded-xl bg-white text-base font-semibold text-[#0b57d0] dark:bg-[#131314] dark:text-[#a8c7fa]">
              T
            </span>
            <span className="flex items-center gap-1 text-[0.9375rem]">
              Travel desk
              <VerifiedSeal className="size-4" />
            </span>
            <span className={cn("text-xs", secondary)}>
              Flights and bookings
            </span>
          </div>
          <div className="-mx-4 -mt-5 -mb-4 flex flex-col rounded-t-[1.25rem] bg-white px-4 pt-4 pb-4 dark:bg-[#131314]">
            <Bubble look={look}>Hi, this is your travel desk.</Bubble>
          </div>
        </>
      );
    case "ui":
      return (
        // The agent's component, rendered as the card's image: a boarding
        // pass with its own layout, which no stock card has. Its actions are
        // rows in the card, each with its glyph.
        <RcsCard
          look={look}
          media={
            <span className="flex flex-col gap-2.5 bg-[#0b57d0] px-3.5 py-3 text-white dark:bg-[#0842a0]">
              <span className="flex items-center justify-between text-xs opacity-85">
                <span>Boarding pass</span>
                <span>Flight 482</span>
              </span>
              <span className="flex items-center gap-2 text-lg leading-none font-semibold">
                SFO
                <span className="h-px flex-1 bg-white/50" />
                <Plane className="size-4 fill-current" />
                <span className="h-px flex-1 bg-white/50" />
                DEN
              </span>
              <span className="flex items-end gap-3">
                {[
                  ["Boards", "6:25 AM"],
                  ["Gate", "B12"],
                  ["Seat", "14C"],
                ].map(([label, value]) => (
                  <span key={label} className="flex flex-col leading-tight">
                    <span className="text-[0.625rem] opacity-75">{label}</span>
                    <span className="font-semibold">{value}</span>
                  </span>
                ))}
                <span className="ms-auto rounded-md bg-white p-1 text-[#0b57d0]">
                  <QrCode className="size-6" />
                </span>
              </span>
            </span>
          }
          actions={[
            {
              label: "Add to calendar",
              icon: <CalendarPlus className="size-3.5" />,
            },
            {
              label: "Choose seat",
              icon: <Globe className="size-3.5" />,
              detail: "https://travel.example/seats",
            },
          ]}
        />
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
        : channel === "sms"
          ? SmsVisual
          : IMessageVisual;
  return (
    <div
      aria-hidden="true"
      className={cn(
        // It fills its card above the caption, so the captions in a row line up.
        "relative flex min-h-40 flex-1 flex-col justify-end gap-1.5 overflow-hidden border-b p-4 pt-6 text-[0.8125rem] leading-snug",
        look.screen,
      )}
    >
      <Visual kind={kind} look={look} />
    </div>
  );
}
