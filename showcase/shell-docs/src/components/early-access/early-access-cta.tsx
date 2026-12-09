"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { earlyAccessChannel } from "@/lib/early-access/channels";
import type { EarlyAccessChannelId } from "@/lib/early-access/channels";
import { trackEvent } from "@/lib/telemetry/analytics";

/**
 * "Get early access": a link to the channel's wait list, which lives behind
 * sign-in on CopilotKit's Ops app. A click reports
 * `docs.channel_early_access_clicked` with the channel and where on the page
 * the button sits, so the wait list's own events (sent after sign-in, from
 * another domain) have a first step to follow.
 */
export function EarlyAccessCta({
  channel,
  location,
  children,
  className,
}: {
  channel: EarlyAccessChannelId;
  /** Where on the page the button sits. */
  location: "hero" | "closing";
  children: ReactNode;
  className?: string;
}) {
  const href = earlyAccessChannel(channel)!.waitlistUrl;
  return (
    <Button
      nativeButton={false}
      render={
        // react-doctor-disable-next-line react-doctor/anchor-has-content -- the Button renders its children inside this anchor through the render prop
        <a
          href={href}
          onClick={() => {
            trackEvent("docs.channel_early_access_clicked", {
              channel,
              location,
              destination: href,
            });
          }}
        />
      }
      className={cn(
        "h-11 rounded-full bg-foreground px-5 text-base text-background hover:bg-foreground/85",
        className,
      )}
    >
      {children}
    </Button>
  );
}
