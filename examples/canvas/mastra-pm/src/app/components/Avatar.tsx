import { useState } from "react";

const sizes = {
  sm: "size-6 text-[10px]",
  md: "size-9 text-xs",
} as const;

/** A person's photo, or their initials when the photo cannot load. */
export function Avatar({
  name,
  image,
  size,
}: {
  name: string;
  image?: string;
  size: keyof typeof sizes;
}) {
  // Remember which URL failed, not just that one did, so a person whose photo
  // changes gets the new one tried instead of keeping their initials.
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const className = `${sizes[size]} shrink-0 rounded-full bg-[var(--ck-grey-300)] object-cover`;

  if (image && image !== failedImage) {
    return (
      // Decorative: the name always sits beside it.
      <img
        src={image}
        alt=""
        className={className}
        onError={() => setFailedImage(image)}
      />
    );
  }

  // First and last name, like the generated avatar images.
  const words = name.split(/\s+/).filter(Boolean);
  const initials = [words[0], words.length > 1 ? words.at(-1) : undefined]
    .map((word) => word?.[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <span
      aria-hidden="true"
      className={`${className} flex items-center justify-center font-semibold text-[var(--ck-text-secondary)]`}
    >
      {initials}
    </span>
  );
}
