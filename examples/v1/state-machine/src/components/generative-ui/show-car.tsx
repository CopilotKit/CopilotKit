import { cn } from "@/lib/utils/cn";
import type { Car } from "@/lib/types";
import { AnimatedCard } from "@/components/animated-card";
import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import {
  cardTitleClassName,
  primaryButtonClassName,
  secondaryButtonClassName,
} from "./styles";

interface ShowCarProps {
  car: Car;
  onSelect: () => void;
  onReject?: () => void;
  status: ToolCallStatus;
  className?: string;
}

const ColorDisplay = ({ color }: { color?: string }) => {
  if (!color) return null;

  return (
    <span className="flex items-center gap-2">
      <span
        aria-hidden="true"
        className="h-4 w-4 rounded-full border border-black/10"
        style={{ backgroundColor: color }}
      />
      <span className="text-sm text-[var(--ck-text-primary)]">{color}</span>
    </span>
  );
};

/**
 * The car's photo, once the tool's arguments are complete. While they stream,
 * the path can be cut short, and each partial path is a failed image request.
 */
const CarImage = ({ car, status }: { car: Car; status: ToolCallStatus }) => {
  const argsComplete = status !== ToolCallStatus.InProgress;
  return (
    <div
      className={cn(
        "relative h-[200px] w-full overflow-hidden bg-[var(--ck-grey-200)]",
        !argsComplete && "animate-pulse",
      )}
    >
      {argsComplete && car?.image?.src && (
        <Image
          width={400}
          height={300}
          sizes="(max-width: 640px) 100vw, 384px"
          src={car.image.src}
          alt={car.image.alt || ""}
          className="h-full w-full object-cover"
        />
      )}
    </div>
  );
};

export function ShowCar({
  car,
  onSelect,
  onReject,
  status,
  className,
}: ShowCarProps) {
  const carDetails = [
    { label: "Make", value: car.make },
    { label: "Model", value: car.model },
    { label: "Year", value: car.year },
    { label: "Color", value: <ColorDisplay color={car.color} /> },
    { label: "Price", value: `$${car.price?.toLocaleString()}`, bold: true },
  ];

  const isWaitingForChoice = status !== ToolCallStatus.Complete;

  return (
    <AnimatedCard
      status={status}
      className={cn("max-w-sm gap-0 overflow-hidden p-0", className)}
    >
      <CarImage car={car} status={status} />

      <div className="space-y-1 px-5 pt-4 pb-5">
        <h3 className={cn(cardTitleClassName, "mb-2")}>
          {car.year} {car.make} {car.model}
        </h3>
        <dl>
          {carDetails.map(({ label, value, bold }) => (
            <div key={label} className="flex items-center justify-between py-1">
              <dt className="text-sm text-[var(--ck-text-secondary)]">
                {label}
              </dt>
              <dd
                className={cn(
                  "text-[var(--ck-text-primary)]",
                  bold ? "text-base font-semibold tabular-nums" : "text-sm",
                )}
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>

        {isWaitingForChoice && (
          <div className="flex gap-2 border-t border-[var(--ck-grey-300)] pt-4 mt-3">
            {onReject && (
              <button
                type="button"
                className={cn(secondaryButtonClassName, "flex-1")}
                disabled={status !== ToolCallStatus.Executing}
                onClick={onReject}
              >
                Other options
              </button>
            )}
            <button
              type="button"
              className={cn(primaryButtonClassName, "flex-1")}
              disabled={status !== ToolCallStatus.Executing}
              onClick={onSelect}
            >
              Select
            </button>
          </div>
        )}
      </div>
    </AnimatedCard>
  );
}

/** Width of the fade that marks an edge of the list with more cars past it. */
const EDGE_FADE = "32px";

type ScrollEdges = { start: boolean; end: boolean };

/** Which edges of a horizontal scroller have more content past them. */
export function scrollEdges(scroller: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): ScrollEdges {
  return {
    start: scroller.scrollLeft > 1,
    end: scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1,
  };
}

/** A mask that fades out the given edges, or undefined for none. */
export function edgeFadeMask({ start, end }: ScrollEdges): string | undefined {
  if (!start && !end) return undefined;
  const from = start ? `transparent, black ${EDGE_FADE}` : "black";
  const to = end ? `black calc(100% - ${EDGE_FADE}), transparent` : "black";
  return `linear-gradient(to right, ${from}, ${to})`;
}

/**
 * Fade whichever edges of a horizontal scroller have more content past them,
 * so a card cut off at the edge reads as "scroll for more".
 */
function useScrollEdgeFade() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<ScrollEdges>({
    start: false,
    end: false,
  });

  const update = useCallback(() => {
    if (!ref.current) return;
    const next = scrollEdges(ref.current);
    setEdges((previous) =>
      previous.start === next.start && previous.end === next.end
        ? previous
        : next,
    );
  }, []);

  // Cards stream in one by one, which changes the scroll width without
  // resizing the scroller, so measure after every render as well.
  useEffect(update);
  useEffect(() => {
    const scroller = ref.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [update]);

  const mask = edgeFadeMask(edges);
  const style: CSSProperties | undefined = mask
    ? { maskImage: mask, WebkitMaskImage: mask }
    : undefined;
  return { ref, onScroll: update, style };
}

interface ShowCarsProps {
  cars: Car[];
  onSelect: (car: Car, index: number) => void;
  status: ToolCallStatus;
  /** Index of the car the person already chose, if the list remounts. */
  selectedIndex?: number;
}

export function ShowCars({
  cars,
  onSelect,
  status,
  selectedIndex,
}: ShowCarsProps) {
  const [selected, setSelected] = useState<number | null>(
    selectedIndex ?? null,
  );

  const handleSelect = (car: Car, index: number) => {
    if (status !== ToolCallStatus.Executing) return;

    setSelected(index);
    onSelect(car, index);
  };

  const fade = useScrollEdgeFade();

  return (
    <div
      ref={fade.ref}
      onScroll={fade.onScroll}
      style={fade.style}
      className="flex max-w-full flex-row gap-3 overflow-x-auto pb-2"
    >
      {cars.map((car, index) => {
        // Don't render if there's a selected car and this isn't it
        if (selected !== null && index !== selected) return null;

        return (
          // Narrower than the list on a phone, so the next card peeks in.
          <motion.div
            key={index}
            className="w-[min(272px,85%)] shrink-0"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: index * 0.2 }}
          >
            <ShowCar
              car={car}
              onSelect={() => handleSelect(car, index)}
              status={status}
            />
          </motion.div>
        );
      })}
    </div>
  );
}
