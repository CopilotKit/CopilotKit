import { useId } from "react";
import type { ReactNode } from "react";
import {
  ArrowLeft,
  AudioLines,
  BadgeCheck,
  BatteryFull,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  EllipsisVertical,
  Image as ImageIcon,
  List,
  Mic,
  Plus,
  Signal,
  Smile,
  Video,
  Wifi,
} from "lucide-react";
import { cn } from "@/lib/cn";
import type { EarlyAccessChannelId } from "@/lib/early-access/channels";
import type { ConversationMessage } from "@/lib/early-access/copy";

// A phone-style transcript in each channel's own look: iMessage's blue
// bubbles, SMS's green ones, WhatsApp's bubbles with reply buttons, and an
// RCS rich card with suggested replies. Each look is drawn from the
// platform's own screenshots, not from memory: Apple's support and newsroom
// images of Messages (iOS 26), Meta's Cloud API docs (WhatsApp's current iOS
// design), and Google's RCS Business Messaging docs (Google Messages).
// Change one only against a reference image. Plain HTML and CSS: the transcript is
// real text in the DOM, read in order, with who said what; the phone's chrome
// (status bar, header, composer, timestamps) is hidden from screen readers.
// The channels' colors are deepened where needed so every bubble's text
// clears 4.5:1, in both themes.

interface Theme {
  screen: string;
  /** "iMessage", "Text Message": the thread's label over the first message. */
  threadLabel?: string;
  incoming: string;
  outgoing: string;
  /** Under a message: reply buttons, suggested replies. */
  choices: "buttons" | "chips" | "numbered";
  chip: string;
  card: "bubble" | "rich" | "text";
  cardSurface: string;
  cardAction: string;
  composer: string;
  composerLabel: string;
  /** Small times inside each bubble, as WhatsApp shows them. */
  stamps: string | null;
  /** The tail at a bubble's bottom corner, on the sender's side, and its fill. */
  tail?: { shape: "apple" | "whatsapp"; incoming: string; outgoing: string };
}

const APPLE_INCOMING =
  "relative rounded-[1.15rem] bg-[#e9e9eb] text-black dark:bg-[#262628] dark:text-white";
const APPLE_INCOMING_TAIL = "fill-[#e9e9eb] dark:fill-[#262628]";

const THEMES: Record<EarlyAccessChannelId, Theme> = {
  imessage: {
    screen: "bg-white dark:bg-black",
    threadLabel: "iMessage",
    incoming: APPLE_INCOMING,
    outgoing: "relative rounded-[1.15rem] bg-[#0068e0] text-white",
    tail: {
      shape: "apple",
      incoming: APPLE_INCOMING_TAIL,
      outgoing: "fill-[#0068e0]",
    },
    choices: "chips",
    chip: "rounded-full border border-[#0068e0]/35 px-3 py-1 text-[#0068e0] dark:border-[#4d9fff]/45 dark:text-[#4d9fff]",
    card: "bubble",
    cardSurface: APPLE_INCOMING,
    cardAction: "text-[#0068e0] dark:text-[#4d9fff]",
    composer:
      "border-[#d1d1d6] text-[#6e6e73] dark:border-[#3a3a3c] dark:text-[#8e8e93]",
    composerLabel: "iMessage",
    stamps: null,
  },
  sms: {
    screen: "bg-white dark:bg-black",
    threadLabel: "Text Message • SMS",
    incoming: APPLE_INCOMING,
    outgoing: "relative rounded-[1.15rem] bg-[#1d7f39] text-white",
    tail: {
      shape: "apple",
      incoming: APPLE_INCOMING_TAIL,
      outgoing: "fill-[#1d7f39]",
    },
    choices: "numbered",
    chip: "",
    card: "text",
    cardSurface: APPLE_INCOMING,
    cardAction: "",
    composer:
      "border-[#d1d1d6] text-[#6e6e73] dark:border-[#3a3a3c] dark:text-[#8e8e93]",
    composerLabel: "Text Message • SMS",
    stamps: null,
  },
  whatsapp: {
    screen: "bg-[#f4f1ec] dark:bg-[#0b141a]",
    // One large radius; the corner beside the tail is tighter.
    incoming:
      "relative rounded-[1.05rem] rounded-bl-[0.3rem] bg-white text-[#111b21] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] dark:bg-[#202c33] dark:text-[#e9edef]",
    outgoing:
      "relative rounded-[1.05rem] rounded-br-[0.3rem] bg-[#d9fdd3] text-[#111b21] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] dark:bg-[#005c4b] dark:text-[#e9edef]",
    tail: {
      shape: "whatsapp",
      incoming: "fill-white dark:fill-[#202c33]",
      outgoing: "fill-[#d9fdd3] dark:fill-[#005c4b]",
    },
    choices: "buttons",
    // A button row inside the bubble. The green is WhatsApp's own on Android
    // (#198755), which clears 4.5:1 on white; iOS draws it lighter.
    chip: "flex items-center justify-center gap-1.5 border-t border-black/15 py-2 text-[#198755] dark:border-white/10 dark:text-[#21c063]",
    card: "bubble",
    cardSurface:
      "rounded-[1.05rem] rounded-bl-[0.3rem] bg-white text-[#111b21] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] dark:bg-[#202c33] dark:text-[#e9edef]",
    cardAction: "text-[#198755] dark:text-[#21c063]",
    composer:
      "border-transparent bg-white text-[#667781] dark:bg-[#202c33] dark:text-[#8696a0]",
    composerLabel: "Message",
    stamps: "text-[#667781] dark:text-[#8696a0]",
  },
  rcs: {
    screen: "bg-white dark:bg-[#131314]",
    // Google Messages: pill bubbles in a blue-grey, no tails.
    incoming:
      "rounded-[1.25rem] bg-[#f0f4f9] text-[#1f1f1f] dark:bg-[#2d2f31] dark:text-[#e3e3e3]",
    outgoing:
      "rounded-[1.25rem] bg-[#0b57d0] text-white dark:bg-[#a8c7fa] dark:text-[#062e6f]",
    choices: "chips",
    // Suggestion chips: a light outline and grey text, never blue.
    chip: "flex items-center gap-1.5 rounded-full border border-[#c4c7c5] px-3 py-1.5 text-[#444746] dark:border-[#444746] dark:text-[#c4c7c5]",
    card: "rich",
    // A rich card: filled, with no outline; its actions are white rows in it.
    cardSurface:
      "rounded-[1.25rem] bg-[#f0f4f9] text-[#1f1f1f] dark:bg-[#2d2f31] dark:text-[#e3e3e3]",
    cardAction: "bg-white dark:bg-[#131314]",
    composer:
      "border-transparent bg-[#f0f4f9] text-[#444746] dark:bg-[#2d2f31] dark:text-[#c4c7c5]",
    composerLabel: "RCS message",
    stamps: null,
  },
};

/** A channel's colors and shapes, for the feature pictures (./feature-visual). */
export type ChannelLook = Pick<
  Theme,
  | "screen"
  | "incoming"
  | "outgoing"
  | "chip"
  | "cardSurface"
  | "cardAction"
  | "stamps"
  | "tail"
>;

// react-doctor-disable-next-line react-doctor/only-export-components -- the channel look sits next to the preview that draws it; the feature pictures read it too
export function channelLook(channel: EarlyAccessChannelId): ChannelLook {
  return THEMES[channel];
}

/** The times the transcript shows: a minute apart from 9:41. */
const stamp = (index: number) => `9:${String(41 + index).padStart(2, "0")} AM`;

/**
 * The tail at the bottom corner of a bubble, on the sender's side: Messages'
 * hook, which runs into the bubble's round corner, or WhatsApp's small wedge.
 */
export function BubbleTail({
  shape = "whatsapp",
  mine,
  className,
}: {
  shape?: "apple" | "whatsapp";
  mine?: boolean;
  className: string;
}) {
  if (shape === "apple") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 20 14"
        className={cn(
          "absolute bottom-0 h-3.5 w-5",
          mine ? "-right-[6px] -scale-x-100" : "-left-[6px]",
          className,
        )}
      >
        <path d="M6 1c0 6.5-2 10.5-6 13 6 .6 13-1 18-3.5V1z" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 8 10"
      className={cn(
        "absolute bottom-0 h-2.5 w-2",
        mine ? "-right-[5px] -scale-x-100" : "-left-[5px]",
        className,
      )}
    >
      <path d="M8 0c0 5.5-3 9-8 10h8z" />
    </svg>
  );
}

/** WhatsApp's reply arrow, the outline that leads each reply button. */
function ReplyArrow() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      className="size-4 shrink-0"
    >
      <path d="M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z" />
    </svg>
  );
}

/**
 * A WhatsApp interactive message: one bubble holding an optional image
 * header, the text with its time, then a hairline and a row per button.
 * The buttons are part of the bubble, not rows under it.
 */
export function WhatsAppInteractive({
  look,
  header,
  time,
  buttons,
  buttonKind = "reply",
  label = "Reply buttons",
  className,
  children,
}: {
  look: ChannelLook;
  /** The message's image header, inset in the bubble. */
  header?: ReactNode;
  time: string;
  buttons: string[];
  /** A reply button leads with the reply arrow; a list button with the list glyph. */
  buttonKind?: "reply" | "list";
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("relative w-[80%] self-start", className)}>
      <div className={cn("overflow-hidden", look.cardSurface)}>
        {header ? (
          <div className="m-1 overflow-hidden rounded-[0.8rem]">{header}</div>
        ) : null}
        <div className="px-3 py-[0.4375rem] break-words">
          {children}
          <span
            aria-hidden="true"
            className={cn(
              "float-right ms-2 mt-1.5 translate-y-1 text-[0.6875rem] leading-none",
              look.stamps,
            )}
          >
            {time}
          </span>
        </div>
        <ul aria-label={label} className="clear-both flex flex-col">
          {buttons.map((button) => (
            <li key={button} className={look.chip}>
              {buttonKind === "list" ? (
                <List aria-hidden="true" className="size-4 shrink-0" />
              ) : (
                <ReplyArrow />
              )}
              {button}
            </li>
          ))}
        </ul>
      </div>
      {look.tail ? <BubbleTail className={look.tail.incoming} /> : null}
    </div>
  );
}

export function ConversationPreview({
  channel,
  name,
  contact,
  messages,
}: {
  channel: EarlyAccessChannelId;
  /** The channel's display name. */
  name: string;
  contact: string;
  messages: ConversationMessage[];
}) {
  const theme = THEMES[channel];
  const captionId = useId();
  return (
    <figure
      aria-labelledby={captionId}
      // A framed illustration: the stage's broad shell shadow (--lift-stage).
      className="w-full max-w-[20.5rem] rounded-[2.9rem] bg-[#1b1b1f] p-2.5 shadow-lift-stage ring-1 ring-black/5 dark:bg-[#2a2a31] dark:ring-white/10"
    >
      <figcaption id={captionId} className="sr-only">
        An example {name} conversation with {contact}
      </figcaption>
      <div
        className={cn(
          "flex min-h-[35rem] flex-col overflow-hidden rounded-[2.3rem] text-[0.875rem] leading-snug",
          theme.screen,
        )}
      >
        <StatusBar channel={channel} />
        <Header channel={channel} contact={contact} />
        <ol
          className={cn(
            "flex flex-1 flex-col justify-end gap-1 px-3 pt-3 pb-2",
            channel === "whatsapp" && "px-2.5",
          )}
        >
          {theme.threadLabel ? (
            <li
              aria-hidden="true"
              className="mb-2 text-center text-[0.6875rem] leading-tight text-[#6e6e73] dark:text-[#8e8e93]"
            >
              {theme.threadLabel}
              <br />
              <span className="font-semibold">Today</span> 9:41 AM
            </li>
          ) : null}
          {messages.map((message, index) => (
            <Message
              // react-doctor-disable-next-line react-doctor/no-array-index-as-key -- a fixed transcript that never reorders; the same line can repeat, so the position is its identity
              key={index}
              message={message}
              theme={theme}
              contact={contact}
              time={stamp(index)}
              // Messages from the same side sit close; a new speaker gets room.
              spaced={index > 0 && messages[index - 1].from !== message.from}
              tailed={messages[index + 1]?.from !== message.from}
            />
          ))}
        </ol>
        <Composer channel={channel} theme={theme} />
      </div>
    </figure>
  );
}

/** A button row in an RCS rich card: a label, or a labelled action. */
export type RcsCardAction =
  | string
  | { label: string; icon?: ReactNode; detail?: string };

/**
 * An RCS rich card as Google Messages draws it: a filled card with no
 * outline, its media edge to edge at the top, a title and a grey line, then
 * its replies and actions as white rows inside the card.
 */
export function RcsCard({
  look,
  media,
  title,
  body,
  actions = [],
  className,
}: {
  look: ChannelLook;
  /** The card's image, edge to edge under its top corners. */
  media?: ReactNode;
  title?: string;
  body?: string;
  actions?: RcsCardAction[];
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden",
        look.cardSurface,
        className,
      )}
    >
      {media}
      {title || body ? (
        <div className="flex flex-col gap-0.5 px-3.5 py-3">
          {title ? <p className="font-medium">{title}</p> : null}
          {body ? (
            <p className="text-[#444746] dark:text-[#c4c7c5]">{body}</p>
          ) : null}
        </div>
      ) : null}
      {actions.length ? (
        // One group with large outer corners; a thin gap of the card's own
        // color parts the rows, not a line.
        <ul
          aria-label="Card actions"
          className={cn(
            "mx-3 mb-3 flex flex-col gap-0.5 overflow-hidden rounded-[1.1rem]",
            !title && !body && "mt-3",
          )}
        >
          {actions.map((action) => {
            const row = typeof action === "string" ? { label: action } : action;
            return (
              <li
                key={row.label}
                className={cn(
                  "flex min-h-10 items-center gap-2.5 rounded-[4px] px-3.5 py-2",
                  look.cardAction,
                )}
              >
                {row.icon ? (
                  <span
                    aria-hidden="true"
                    className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#f0f4f9] text-[#444746] dark:bg-[#2d2f31] dark:text-[#c4c7c5]"
                  >
                    {row.icon}
                  </span>
                ) : null}
                <span className="flex min-w-0 flex-col leading-tight">
                  {row.label}
                  {row.detail ? (
                    <span className="truncate text-xs text-[#444746] dark:text-[#c4c7c5]">
                      {row.detail}
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

// react-doctor-disable-next-line react-doctor/no-high-complexity-react-function -- one message draws each channel's bubble shape; the branches are the channels' own looks
function Message({
  message,
  theme,
  contact,
  time,
  spaced,
  tailed,
}: {
  message: ConversationMessage;
  theme: Theme;
  contact: string;
  time: string;
  spaced: boolean;
  /** The last bubble of a run from one sender carries the tail. */
  tailed: boolean;
}) {
  const mine = message.from === "person";
  const speaker = <span className="sr-only">{mine ? "You" : contact}: </span>;
  const bubble = (children: ReactNode, className?: string) => (
    <div
      className={cn(
        "w-fit max-w-[80%] px-3 py-[0.4375rem] break-words",
        mine
          ? cn("self-end", theme.outgoing)
          : cn("self-start", theme.incoming),
        className,
      )}
    >
      {children}
      {theme.stamps ? (
        <span
          aria-hidden="true"
          className={cn(
            "float-right ms-2 mt-1.5 translate-y-1 text-[0.6875rem] leading-none",
            theme.stamps,
          )}
        >
          {time}
        </span>
      ) : null}
      {theme.tail && tailed ? (
        <BubbleTail
          shape={theme.tail.shape}
          mine={mine}
          className={mine ? theme.tail.outgoing : theme.tail.incoming}
        />
      ) : null}
    </div>
  );

  let body: ReactNode;
  if (message.kind === "text") {
    body = bubble(message.text);
  } else if (message.kind === "choices") {
    body =
      theme.choices === "numbered" ? (
        bubble(
          <>
            {message.text}
            <span className="sr-only"> Replies:</span>
            <ol className="mt-1">
              {message.choices.map((choice, index) => (
                <li key={choice}>
                  {index + 1}. {choice}
                </li>
              ))}
            </ol>
          </>,
        )
      ) : theme.choices === "buttons" ? (
        // Reply buttons are rows inside the message's own bubble.
        <WhatsAppInteractive look={theme} time={time} buttons={message.choices}>
          {message.text}
        </WhatsAppInteractive>
      ) : (
        // Suggested replies run under the message, from the screen's far edge.
        <div className="flex flex-col gap-2">
          {bubble(message.text)}
          <ul
            aria-label="Suggested replies"
            className="flex flex-wrap justify-end gap-1.5"
          >
            {message.choices.map((choice) => (
              <li key={choice} className={theme.chip}>
                {choice}
              </li>
            ))}
          </ul>
        </div>
      );
  } else if (theme.card === "text") {
    // SMS has no cards: the same facts, as words.
    body = bubble(
      <>
        <span className="font-semibold">{message.title}</span>
        <br />
        {message.body}
        {message.actions.length ? (
          <>
            <br />
            Reply: {message.actions.join(", ")}
          </>
        ) : null}
      </>,
    );
  } else if (theme.card === "rich") {
    body = (
      <RcsCard
        look={theme}
        title={message.title}
        body={message.body}
        actions={message.actions}
      />
    );
  } else {
    // A card on a channel with no card of its own: a bubble with its actions.
    body = bubble(
      <>
        <span className="font-semibold">{message.title}</span>
        <br />
        {message.body}
        {message.actions.length ? (
          <>
            <br />
            {message.actions.join(" · ")}
          </>
        ) : null}
      </>,
    );
  }

  return (
    <li className={cn("flex flex-col", spaced && "mt-2.5")}>
      {speaker}
      {body}
    </li>
  );
}

function StatusBar({ channel }: { channel: EarlyAccessChannelId }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex h-9 shrink-0 items-center justify-between px-6 pt-1 text-[0.75rem] font-semibold text-black dark:text-white",
        channel === "rcs" && "bg-[#f0f4f9] dark:bg-[#1e1f20]",
      )}
    >
      <span>9:41</span>
      <span className="flex items-center gap-1">
        <Signal className="size-3.5" />
        <Wifi className="size-3.5" />
        <BatteryFull className="size-4" />
      </span>
    </div>
  );
}

function Avatar({
  contact,
  className,
}: {
  contact: string;
  className: string;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full font-semibold",
        className,
      )}
    >
      {contact.trim().charAt(0).toUpperCase()}
    </span>
  );
}

function Header({
  channel,
  contact,
}: {
  channel: EarlyAccessChannelId;
  contact: string;
}) {
  if (channel === "whatsapp") {
    // The current iOS chat header: light, over the chat's own background.
    const pill =
      "flex h-8 items-center justify-center rounded-full bg-white text-[#111b21] shadow-[0_1px_2px_rgb(11_20_26/0.1)] dark:bg-[#202c33] dark:text-[#e9edef]";
    return (
      <div
        aria-hidden="true"
        className="flex h-12 shrink-0 items-center gap-2 px-3 text-[#111b21] dark:text-[#e9edef]"
      >
        <span className={cn(pill, "w-8")}>
          <ChevronLeft className="size-5" />
        </span>
        <Avatar
          contact={contact}
          className="size-8 bg-[#dfe5e7] text-sm text-[#54656f]"
        />
        <span className="min-w-0 flex-1 truncate font-semibold">{contact}</span>
        <span className={cn(pill, "w-11")}>
          <Video className="size-[1.125rem]" />
        </span>
      </div>
    );
  }
  if (channel === "rcs") {
    // Google Messages: a blue-grey band with the brand's logo (a rounded
    // square), its name, and the filled verified seal; the conversation is a
    // white sheet with round top corners under it.
    return (
      <div
        aria-hidden="true"
        className="shrink-0 bg-[#f0f4f9] dark:bg-[#1e1f20]"
      >
        <div className="flex h-12 items-center gap-2.5 px-3 text-[#1f1f1f] dark:text-[#e3e3e3]">
          <ArrowLeft className="size-5" />
          <span className="flex size-8 shrink-0 items-center justify-center rounded-[0.6rem] bg-white text-sm font-semibold text-[#0b57d0] dark:bg-[#131314] dark:text-[#a8c7fa]">
            {contact.trim().charAt(0).toUpperCase()}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <span className="truncate">{contact}</span>
            <VerifiedSeal className="size-4" />
          </span>
          <EllipsisVertical className="size-5" />
        </div>
        <div className="h-4 rounded-t-[1.25rem] bg-white dark:bg-[#131314]" />
      </div>
    );
  }
  // iMessage and SMS share Messages' header (iOS 26): round buttons at the
  // corners, the contact's picture in the middle, and the name in a pill.
  const round =
    "absolute top-1 flex size-8 items-center justify-center rounded-full bg-white text-black shadow-[0_1px_4px_rgb(0_0_0/0.14)] ring-1 ring-black/5 dark:bg-[#1c1c1e] dark:text-white dark:ring-white/10";
  return (
    <div
      aria-hidden="true"
      className="relative flex shrink-0 flex-col items-center pt-1 pb-2 text-black dark:text-white"
    >
      <span className={cn(round, "left-3")}>
        <ChevronLeft className="size-5" />
      </span>
      {channel === "imessage" ? (
        <span className={cn(round, "right-3")}>
          <Video className="size-4" />
        </span>
      ) : null}
      <Avatar
        contact={contact}
        className="size-10 bg-[#a4a4ab] text-base text-white dark:bg-[#5b5b60]"
      />
      <span className="-mt-1.5 flex items-center gap-0.5 rounded-full bg-white px-2 py-0.5 text-[0.6875rem] leading-none font-semibold shadow-[0_1px_4px_rgb(0_0_0/0.14)] ring-1 ring-black/5 dark:bg-[#1c1c1e] dark:ring-white/10">
        {contact}
        <ChevronRight className="size-2.5 opacity-50" />
      </span>
    </div>
  );
}

/** Google Messages' verified badge: a filled seal with a white check. */
export function VerifiedSeal({ className }: { className?: string }) {
  return (
    <BadgeCheck
      className={cn(
        "shrink-0 fill-[#0b57d0] stroke-white dark:fill-[#a8c7fa] dark:stroke-[#062e6f]",
        className,
      )}
    />
  );
}

function Composer({
  channel,
  theme,
}: {
  channel: EarlyAccessChannelId;
  theme: Theme;
}) {
  if (channel === "rcs") {
    // Google Messages: one blue-grey field, and a round microphone button.
    return (
      <div
        aria-hidden="true"
        className="flex shrink-0 items-center gap-2 px-3 pt-1 pb-5"
      >
        <span
          className={cn(
            "flex h-10 flex-1 items-center gap-2 rounded-full border px-3 text-[0.8125rem]",
            theme.composer,
          )}
        >
          <CirclePlus className="size-[1.125rem]" />
          <span className="flex-1">{theme.composerLabel}</span>
          <Smile className="size-[1.125rem]" />
          <ImageIcon className="size-[1.125rem]" />
        </span>
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#c4eed0] text-[#0f5223] dark:bg-[#0f5223] dark:text-[#c4eed0]">
          <AudioLines className="size-[1.125rem]" />
        </span>
      </div>
    );
  }
  return (
    <div
      aria-hidden="true"
      className="flex shrink-0 items-center gap-2 px-3 pt-1 pb-5"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-black/5 text-[#6e6e73] dark:bg-white/10 dark:text-[#8e8e93]">
        <Plus className="size-4" />
      </span>
      <span
        className={cn(
          "flex h-9 flex-1 items-center justify-between rounded-full border px-3.5 text-[0.8125rem]",
          theme.composer,
        )}
      >
        {theme.composerLabel}
        <Mic className="size-4" />
      </span>
    </div>
  );
}
