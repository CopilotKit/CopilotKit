"use client";

import Link from "next/link";
import { ArrowRight, Info } from "lucide-react";
import { EarlyAccessBadge } from "@/components/early-access/badge";
import { EarlyAccessCta } from "@/components/early-access/early-access-cta";
import { ChannelDemoBooker } from "@/components/early-access/booker";
import { ConversationPreview } from "@/components/early-access/conversation";
import { FeatureVisual } from "@/components/early-access/feature-visual";
import { FrameworkLogo } from "@/components/icons/framework-icons";
import { FrontendLogo, frontendGlyph } from "@/components/icons/frontend-logo";
import { useIntegrationClickTracking } from "@/components/telemetry/homepage";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { frontendHref } from "@/lib/live-scope";
import type { EarlyAccessChannelId } from "@/lib/early-access/channels";
import {
  EARLY_ACCESS_CHANNEL_COPY,
  SHARED_EARLY_ACCESS_COPY,
  linkSegments,
} from "@/lib/early-access/copy";
import type { TextLink } from "@/lib/early-access/copy";
import { ChannelSwitcher } from "./channel-switcher";
import { AGENT_FRAMEWORKS, FRONTENDS } from "./data";
import { DFooter } from "./home-d";
import { LinkCard, Tray } from "./link-card";
import { useStackHref } from "./stack-href";

/** The Channels overview. */
const CHANNELS_OVERVIEW = "/slack";

const sectionTitle = "text-2xl leading-tight font-medium tracking-[-0.03em]";
/** A card standing on the page, as the home's: 12px, a hairline, a lift. */
const card = "rounded-lg border bg-card shadow-card dark:bg-[#13131b]";
/** A link inside a line of text, as the docs' prose links. */
const inlineLink =
  "rounded-sm font-medium text-primary underline decoration-[1.5px] underline-offset-[3.5px] outline-none transition-opacity hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none";

/** Shared lines name the channel as "{channel}". */
const fill = (text: string, name: string) => text.replaceAll("{channel}", name);

/** A line of copy with its links (`/sms` in iMessage's Android line). */
function Linked({ text, links }: { text: string; links?: TextLink[] }) {
  return linkSegments(text, links).map((segment, index) =>
    segment.href ? (
      // react-doctor-disable-next-line react-doctor/no-array-index-as-key -- segments of one fixed line of copy, never reordered; the same text can repeat
      <Link key={index} href={segment.href} className={inlineLink}>
        {segment.text}
      </Link>
    ) : (
      segment.text
    ),
  );
}

/**
 * An early-access channel's landing page (/imessage, /whatsapp, /sms, /rcs),
 * kept short: the pitch with the demo booker beside it, a conversation in
 * the channel's own look next to what the channel does beyond text, the agent
 * frameworks a reader can bring, a second way to book, and the other
 * channels. One template; the words are the channel's record in
 * src/lib/early-access/copy.ts.
 */
export function ChannelLanding({ id }: { id: EarlyAccessChannelId }) {
  const copy = EARLY_ACCESS_CHANNEL_COPY[id];
  const shared = SHARED_EARLY_ACCESS_COPY;
  const name = copy.name;
  const stackHref = useStackHref();
  const trackAgentClick = useIntegrationClickTracking();
  // A frontend with no brand mark (SMS) takes the accent, as a card glyph does.
  const glyph = frontendGlyph(id);

  return (
    <div className="mx-auto flex w-full max-w-[72rem] flex-col gap-20 px-5 pt-8 pb-24 md:gap-24 md:px-8 md:pt-12">
      <section className="grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,30rem)] lg:gap-14">
        <div className="flex flex-col items-start gap-7 lg:pt-2">
          {/* The page's one "Early access" mark, beside the picker. */}
          <div className="flex flex-wrap items-center gap-3">
            <ChannelSwitcher channel={id} />
            <EarlyAccessBadge />
          </div>
          <div className="flex flex-col gap-5">
            <h1 className="text-[2.5rem] leading-[1.04] font-normal tracking-[-0.03em] text-balance md:text-[3.5rem]">
              {copy.hero.title}
            </h1>
            <p className="max-w-[36rem] text-lg leading-[1.5] text-muted-foreground">
              {copy.hero.lede}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <EarlyAccessCta channel={id} location="hero">
              {shared.primaryCta}
            </EarlyAccessCta>
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link href={CHANNELS_OVERVIEW} />}
              className="h-11 gap-2 rounded-full bg-card px-5 text-base shadow-lift dark:bg-[#1e1e2a]"
            >
              {shared.secondaryCta}
              <ArrowRight aria-hidden="true" />
            </Button>
          </div>
        </div>
        <ChannelDemoBooker channel={id} />
      </section>

      <div className="grid items-start gap-16 md:grid-cols-[20.5rem_minmax(0,1fr)] md:gap-12 lg:gap-20">
        <section
          aria-labelledby="channel-conversation"
          className="flex flex-col gap-6"
        >
          <div className="flex flex-col gap-2">
            <h2
              id="channel-conversation"
              className={cn(sectionTitle, "text-balance")}
            >
              {fill(shared.conversationTitle, name)}
            </h2>
            <p className="leading-relaxed text-muted-foreground">
              {shared.conversationLede}
            </p>
          </div>
          <ConversationPreview
            channel={id}
            name={name}
            contact={copy.conversation.contact}
            messages={copy.conversation.messages}
          />
        </section>
        <section
          aria-labelledby="channel-beyond"
          className="flex flex-col gap-6"
        >
          <h2 id="channel-beyond" className={sectionTitle}>
            {copy.beyond.title}
          </h2>
          {/* What a person sees in the channel: short cards, two across,
              each under a picture of the feature in the channel's look. */}
          <ul className="grid gap-4 sm:grid-cols-2">
            {copy.beyond.items.map((item) => (
              <li
                key={item.title}
                className={cn(card, "flex flex-col overflow-hidden")}
              >
                {item.visual ? (
                  <FeatureVisual channel={id} kind={item.visual} />
                ) : null}
                {/* Room for two lines, so a row's titles sit level. */}
                <div className="min-h-[7.5rem] p-5">
                  <h3 className="text-base leading-6 font-semibold">
                    {item.title}
                  </h3>
                  <p className="mt-1 leading-relaxed text-muted-foreground">
                    {item.body}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          {/* Everything else, as links only. */}
          <p className="leading-relaxed text-muted-foreground">
            <Linked text={shared.more.text} links={shared.more.links} />
          </p>
          {/* Where the channel also runs another way today (WhatsApp's
              adapter): a quiet aside, as a docs callout. */}
          {copy.note ? (
            <p className="flex gap-2.5 text-sm leading-relaxed text-muted-foreground">
              <Info
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-primary"
              />
              <span>
                <Linked text={copy.note.text} links={copy.note.links} />
              </span>
            </p>
          ) : null}
        </section>
      </div>

      <section aria-labelledby="channel-agents" className="flex flex-col gap-8">
        <div className="flex max-w-[44rem] flex-col gap-3">
          <h2 id="channel-agents" className={sectionTitle}>
            {shared.agents.title}
          </h2>
          <p className="leading-relaxed text-muted-foreground">
            <Linked text={shared.agents.lede} links={shared.agents.ledeLinks} />
          </p>
        </div>
        {/* Every agent framework's mark, small, each opening its docs on the
            reader's frontend. A click reports as the home's Integrations do. */}
        {/* react-doctor-disable-next-line react-doctor/click-events-have-key-events, react-doctor/no-noninteractive-element-interactions -- delegated analytics for the links in the list; the links themselves take the keyboard */}
        <ul className="flex flex-wrap gap-2.5" onClick={trackAgentClick}>
          {AGENT_FRAMEWORKS.map((f) => (
            <li key={f.id}>
              <Link
                href={stackHref("", { framework: f.id })}
                className="inline-flex min-h-9 items-center gap-2 rounded-full border bg-card px-3.5 text-sm font-medium shadow-card transition-colors outline-none hover:border-edge-action hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none pointer-coarse:min-h-11 dark:bg-[#13131b]"
              >
                <FrameworkLogo slug={f.id} size={18} />
                {f.name}
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <section
        aria-labelledby="channel-closing"
        className="flex flex-col items-center gap-5 rounded-2xl border bg-card px-6 py-14 text-center shadow-card md:py-16 dark:bg-[#13131b]"
      >
        <span
          aria-hidden="true"
          className={cn(glyph === "ink" && "text-primary")}
        >
          <FrontendLogo icon={id} size={36} />
        </span>
        {/* Display small: the light display voice, one step down. */}
        <h2
          id="channel-closing"
          className="max-w-[38rem] text-[2.5rem] leading-[1.04] font-normal tracking-[-0.03em] text-balance"
        >
          {copy.closing.title}
        </h2>
        <p className="max-w-[34rem] text-lg leading-[1.5] text-muted-foreground">
          {copy.closing.body}
        </p>
        <EarlyAccessCta channel={id} location="closing" className="mt-2">
          {shared.primaryCta}
        </EarlyAccessCta>
      </section>

      <section aria-labelledby="channel-others" className="flex flex-col gap-5">
        <h2 id="channel-others" className={sectionTitle}>
          {shared.otherChannelsTitle}
        </h2>
        <Tray variant="bare">
          {/* The other channels, those in early access first. */}
          {FRONTENDS.filter((f) => f.kind === "channel" && f.id !== id)
            .sort((a, b) => Number(!!b.earlyAccess) - Number(!!a.earlyAccess))
            .map((f) => (
              <LinkCard
                key={f.id}
                href={frontendHref([], f.id, "")}
                glyph={frontendGlyph(f.id)}
                icon={<FrontendLogo icon={f.id} size={22} />}
                title={f.name}
                description={f.summary}
                badge={f.earlyAccess ? <EarlyAccessBadge /> : undefined}
              />
            ))}
        </Tray>
      </section>

      <DFooter />
    </div>
  );
}
