/*
  Every word on the four early-access channel landing pages on docs.copilotkit.ai (/imessage, /whatsapp, /sms, /rcs),
  in reading order. Each channel's name, its card line, and the "Early access" label live in ./channels, which every
  docs page loads; the rest is here, and only the landing page, its Markdown, its metadata, and its social card load it.

  - Write for the reader, a developer with an agent: what they get, in their words. Leave out how we got here
    (what a channel "builds on", which channels shipped first) and don't repeat that a page is in early access:
    the picker's badge and the "Get early access" button already say it.
  - Keep it short. Every line is a claim someone has to keep true, so the page says what a person sees in the
    channel (typing indicators, reactions, cards) and little else. AG-UI is named once, where the page says any
    agent works; the hero doesn't name it.
  - The example conversations are illustrative, not customer data.
  - iMessage, SMS, and RCS have not shipped, and managed WhatsApp on CopilotKit Intelligence is in early access
    (its adapter, @copilotkit/channels/whatsapp, ships today). The lists name what early access is built to
    support (set by the docs owner, November 2026). Each feature was checked against the platform's own API docs
    (WhatsApp Cloud API, Google's RCS Business Messaging, Apple Messages for Business and the iMessage providers):
    list only what the platform lets a business send. WhatsApp has no polls and no message edits, so neither is
    here. The copy never promises dates, prices, carriers, or coverage.
*/

import { EARLY_ACCESS_CHANNEL_NAMES, EARLY_ACCESS_LABEL } from "./channels";
import type { EarlyAccessChannelId } from "./channels";

export type { EarlyAccessChannelId };

export type ConversationMessage =
  | { from: "person" | "agent"; kind: "text"; text: string }
  /** Agent message with reply buttons (WhatsApp) or suggested replies (RCS). */
  | { from: "agent"; kind: "choices"; text: string; choices: string[] }
  /** RCS rich card. */
  | {
      from: "agent";
      kind: "card";
      title: string;
      body: string;
      actions: string[];
    };

/**
 * The picture over a "Beyond text" card (src/components/early-access/feature-visual.tsx):
 * an illustration of the feature in the channel's own look, not a capture of a real conversation.
 */
export type FeatureVisualKind =
  | "typing"
  | "reaction"
  | "chunks"
  | "poll"
  | "app"
  | "buttons"
  | "list"
  | "media"
  | "ui"
  | "card"
  | "carousel"
  | "replies"
  | "sender"
  | "phone"
  | "thread"
  | "signal"
  | "menu";

/** A link on words in a line of copy: the first `text` in the line links to `href` (a docs path). */
export interface TextLink {
  text: string;
  href: string;
}

/** A line of copy split around its links, in reading order, for the page and its Markdown. */
export function linkSegments(
  line: string,
  links: TextLink[] = [],
): { text: string; href?: string }[] {
  const found = links
    .map((link) => ({ ...link, at: line.indexOf(link.text) }))
    .filter((link) => link.at >= 0)
    .sort((a, b) => a.at - b.at);
  const segments: { text: string; href?: string }[] = [];
  let from = 0;
  for (const link of found) {
    // A link inside one already placed stays plain text.
    if (link.at < from) continue;
    if (link.at > from) segments.push({ text: line.slice(from, link.at) });
    segments.push({ text: link.text, href: link.href });
    from = link.at + link.text.length;
  }
  if (from < line.length) segments.push({ text: line.slice(from) });
  return segments;
}

export interface EarlyAccessChannelCopy {
  id: EarlyAccessChannelId;
  name: string; // "iMessage", "WhatsApp", "SMS", "RCS": from ./channels
  meta: { title: string; description: string }; // title <= 60 chars, description <= 132 chars (the social card cuts it there)
  hero: { title: string; lede: string }; // H1 <= 8 words; lede is one sentence: connect any agent, then what the channel does
  booking: {
    heading: string; // "Book a 25-minute iMessage demo"
    buildingLabel: string; // the optional question, e.g. "What should your agent do in iMessage?"
    buildingPlaceholder: string;
  };
  conversation: { contact: string; messages: ConversationMessage[] }; // 4-6 messages, a realistic use case, channel-appropriate kinds only (SMS and iMessage: text only; WhatsApp: text + choices; RCS: text + card + choices)
  beyond: {
    title: string;
    items: { title: string; body: string; visual?: FeatureVisualKind }[];
  }; // 4-6 things a person sees in the channel, each one short line under a picture of it
  note?: { text: string; links?: TextLink[] }; // one line under the list, where the channel also works another way today
  closing: { title: string; body: string };
}

export const EARLY_ACCESS_CHANNEL_COPY: Record<
  EarlyAccessChannelId,
  EarlyAccessChannelCopy
> = {
  /* Use case: a customer moves a service appointment. Text only. */
  imessage: {
    id: "imessage",
    name: EARLY_ACCESS_CHANNEL_NAMES.imessage,
    meta: {
      title: "Bring your AI agent to iMessage (early access) | CopilotKit",
      description:
        "Connect any agent to iMessage and go beyond text: typing indicators, reactions, photos, voice notes, polls, and generative UI.",
    },
    hero: {
      title: "Bring your agent to iMessage",
      lede: "Connect any agent to iMessage, and go beyond text: typing indicators, reactions, photos, voice notes, polls, and generative UI.",
    },
    booking: {
      heading: "Book a 25-minute iMessage demo",
      buildingLabel: "What should your agent do in iMessage?",
      buildingPlaceholder:
        "For example, let customers reschedule appointments and check on a booking",
    },
    conversation: {
      contact: "Service center",
      messages: [
        {
          from: "person",
          kind: "text",
          text: "Hi, can I move my service appointment to Thursday?",
        },
        {
          from: "agent",
          kind: "text",
          text: "Sure. You're booked Tuesday at 9:00 AM for an oil change. Thursday has 8:30 AM or 2:00 PM open.",
        },
        { from: "person", kind: "text", text: "2 works" },
        {
          from: "agent",
          kind: "text",
          text: "You're set for Thursday at 2:00 PM. Your loaner car request moved with it.",
        },
      ],
    },
    beyond: {
      title: "Beyond text",
      items: [
        {
          title: "Typing indicators",
          body: "People see when your agent is working.",
          visual: "typing",
        },
        {
          title: "Reactions",
          body: "Tapbacks, to and from your agent.",
          visual: "reaction",
        },
        {
          title: "Streaming replies",
          body: "Long answers arrive in chunks, not as one wall of text.",
          visual: "chunks",
        },
        {
          title: "Photos, voice, and files",
          body: "Send and receive photos, voice notes, and documents.",
          visual: "media",
        },
        {
          title: "Polls",
          body: "Ask a question and get a tap back.",
          visual: "poll",
        },
        {
          title: "iMessage apps",
          body: "Generative UI: your agent's own interface, inside the conversation.",
          visual: "app",
        },
      ],
    },
    closing: {
      title: "Messages is already on every iPhone, iPad, and Mac",
      body: "Book a demo and talk through what your agent should do in iMessage.",
    },
  },

  /* Use case: order status and a delivery change, with reply buttons. Button titles stay within WhatsApp's 20
     characters, and no message carries more than three. */
  whatsapp: {
    id: "whatsapp",
    name: EARLY_ACCESS_CHANNEL_NAMES.whatsapp,
    meta: {
      title: "Bring your AI agent to WhatsApp | CopilotKit",
      description:
        "Connect any agent to WhatsApp and go beyond text: reply buttons, lists, photos, voice messages, and generative UI.",
    },
    hero: {
      title: "Bring your agent to WhatsApp",
      lede: "Connect any agent to WhatsApp, and go beyond text: reply buttons, lists, photos, voice messages, and generative UI.",
    },
    booking: {
      heading: "Book a 25-minute WhatsApp demo",
      buildingLabel: "What should your agent do on WhatsApp?",
      buildingPlaceholder:
        "For example, answer order questions and let customers change a delivery",
    },
    conversation: {
      contact: "Order support",
      messages: [
        { from: "person", kind: "text", text: "Hi, where's my order?" },
        {
          from: "agent",
          kind: "choices",
          text: "Order 2391 ships today and arrives Friday between 9 AM and 1 PM.",
          choices: ["Change the day", "Change address", "All good"],
        },
        { from: "person", kind: "text", text: "Change the day" },
        {
          from: "agent",
          kind: "choices",
          text: "Saturday between 10 AM and 2 PM is open. Want me to move it?",
          choices: ["Move to Saturday", "Keep Friday"],
        },
        { from: "person", kind: "text", text: "Move to Saturday" },
        {
          from: "agent",
          kind: "text",
          text: "Done. Order 2391 now arrives Saturday between 10 AM and 2 PM.",
        },
      ],
    },
    beyond: {
      title: "Beyond text",
      items: [
        {
          title: "Reply buttons",
          body: "A choice takes one tap.",
          visual: "buttons",
        },
        {
          title: "Lists",
          body: "Up to ten options in one menu.",
          visual: "list",
        },
        {
          title: "Photos, voice, and files",
          body: "Customers send them, and your agent reads them.",
          visual: "media",
        },
        {
          title: "Generative UI",
          body: "Your agent's components as images, with buttons and forms attached.",
          visual: "ui",
        },
      ],
    },
    note: {
      text: "Prefer to hold the WhatsApp credentials yourself? The WhatsApp adapter is available today.",
      links: [
        {
          text: "WhatsApp adapter",
          href: "/reference/channels/sdk/direct-adapters#whatsapp",
        },
      ],
    },
    closing: {
      title: "Your agent can answer on WhatsApp today",
      body: "Book a demo and talk through what your agent should do on WhatsApp.",
    },
  },

  /* Use case: field-service dispatch, a technician texting between jobs. Text only. */
  sms: {
    id: "sms",
    name: EARLY_ACCESS_CHANNEL_NAMES.sms,
    meta: {
      title: "Bring your AI agent to SMS (early access) | CopilotKit",
      description:
        "Connect any agent to SMS and reach any mobile phone, with no app to install and no account to create.",
    },
    hero: {
      title: "Bring your agent to SMS",
      lede: "Connect any agent to SMS and reach any mobile phone, with no app to install and no account to create.",
    },
    booking: {
      heading: "Book a 25-minute SMS demo",
      buildingLabel: "What should your agent do over SMS?",
      buildingPlaceholder:
        "For example, keep field technicians on schedule and log finished jobs",
    },
    conversation: {
      contact: "Dispatch",
      messages: [
        {
          from: "person",
          kind: "text",
          text: "Done at 18 Alder St. Replaced the blower motor.",
        },
        {
          from: "agent",
          kind: "text",
          text: "Logged on job 4471. Next: 2:30 PM at 9 Birch Ave, AC not cooling. Gate code 2741.",
        },
        { from: "person", kind: "text", text: "Running 20 min late" },
        {
          from: "agent",
          kind: "text",
          text: "Got it. I moved your arrival to 2:50 PM and let the customer know.",
        },
      ],
    },
    beyond: {
      title: "Every phone, no app",
      items: [
        {
          title: "Any mobile phone",
          body: "From a new smartphone to a basic flip phone.",
          visual: "phone",
        },
        {
          title: "Nothing to install",
          body: "No app, no account, no setup.",
          visual: "thread",
        },
        {
          title: "Works without data",
          body: "Texts get through where mobile data doesn't.",
          visual: "signal",
        },
        {
          title: "Plain text",
          body: "Your agent asks and confirms in words.",
          visual: "menu",
        },
      ],
    },
    closing: {
      title: "Every mobile phone can already text",
      body: "Book a demo and talk through what your agent should do over SMS.",
    },
  },

  /* Use case: a traveler moves to an earlier flight from a rich card, then gets suggested replies. Card actions and
     suggested replies stay within RCS's 25 characters. */
  rcs: {
    id: "rcs",
    name: EARLY_ACCESS_CHANNEL_NAMES.rcs,
    meta: {
      title: "Bring your AI agent to RCS (early access) | CopilotKit",
      description:
        "Connect any agent to RCS and go beyond text: rich cards, carousels, suggested replies, and generative UI.",
    },
    hero: {
      title: "Bring your agent to RCS",
      lede: "Connect any agent to RCS, and go beyond text: rich cards, carousels, suggested replies, and generative UI.",
    },
    booking: {
      heading: "Book a 25-minute RCS demo",
      buildingLabel: "What should your agent do in RCS?",
      buildingPlaceholder:
        "For example, help travelers change flights and find their boarding pass",
    },
    conversation: {
      contact: "Travel desk",
      messages: [
        {
          from: "person",
          kind: "text",
          text: "Any earlier flights to Denver tomorrow?",
        },
        {
          from: "agent",
          kind: "card",
          title: "SFO to DEN, 7:05 AM",
          body: "Tomorrow, nonstop. Arrives 10:40 AM. Same fare as your current ticket.",
          actions: ["Switch to this flight", "See other times"],
        },
        { from: "person", kind: "text", text: "Switch to this flight" },
        {
          from: "agent",
          kind: "choices",
          text: "You're on the 7:05 AM to Denver tomorrow, seat 14C. Anything else?",
          choices: ["Send boarding pass", "That's all"],
        },
      ],
    },
    beyond: {
      title: "Beyond text",
      items: [
        {
          title: "Rich cards",
          body: "An image, text, and buttons in one message.",
          visual: "card",
        },
        {
          title: "Carousels",
          body: "Several cards, side by side.",
          visual: "carousel",
        },
        {
          title: "Suggested replies",
          body: "A choice takes one tap.",
          visual: "replies",
        },
        {
          title: "Typing indicators",
          body: "People see when your agent is working.",
          visual: "typing",
        },
        {
          title: "Verified sender",
          body: "Your brand's name and logo on every message.",
          visual: "sender",
        },
        {
          title: "Generative UI",
          body: "Your agent's components on cards, with buttons and web views.",
          visual: "ui",
        },
      ],
    },
    closing: {
      title: "RCS was built for more than plain text",
      body: "Book a demo and talk through what your agent should do in RCS.",
    },
  },
};

/** Copy shared by all four pages. `{channel}` is replaced with the channel name. */
export const SHARED_EARLY_ACCESS_COPY: {
  eyebrow: string; // "Early access"
  primaryCta: string; // "Get early access"
  secondaryCta: string; // link to the Channels overview
  bookingNote: string; // one line under the booker's heading: who the call is with
  conversationTitle: string; // section heading over the phone preview
  conversationLede: string; // one line under it
  more: { text: string; links: TextLink[] }; // the line that ends the list: everything else, as links only
  agents: {
    title: string; // "Backed by any agent", over the frameworks' marks
    lede: string; // the one place the page names AG-UI
    ledeLinks: TextLink[];
  };
  otherChannelsTitle: string;
} = {
  eyebrow: EARLY_ACCESS_LABEL,
  primaryCta: "Get early access",
  secondaryCta: "Explore the Channels SDK",
  bookingNote: "Talk through your use case with a CopilotKit engineer.",
  /* `{channel}` never follows "a" or "an": "an SMS" and "a WhatsApp" need different articles. */
  conversationTitle: "Meet your users where they are",
  conversationLede:
    "One agent across web, mobile, Slack, Teams, iMessage, WhatsApp, and more.",
  more: {
    text: "And much more: every feature of CopilotKit and CopilotKit Intelligence.",
    links: [
      { text: "CopilotKit", href: "/" },
      { text: "CopilotKit Intelligence", href: "/intelligence/overview" },
    ],
  },
  agents: {
    title: "Backed by any agent",
    lede: "Keep the agent you already built. CopilotKit connects to it over AG-UI, on any of these frameworks or your own.",
    ledeLinks: [{ text: "AG-UI", href: "/ag-ui" }],
  },
  otherChannelsTitle: "Other channels",
};
