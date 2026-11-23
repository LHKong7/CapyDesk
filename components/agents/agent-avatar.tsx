"use client";

import Image from "next/image";
import { useState } from "react";

const SIZES = {
  sm: "size-6 text-xs",
  md: "size-8 text-sm",
  lg: "size-10 text-lg",
};

/** An agent's custom emoji, or the CapySpark mascot, on its color. */
export function AgentAvatar({
  name,
  avatar,
  size = "md",
  className = "",
}: {
  name: string;
  avatar: { emoji?: string; color: string };
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const label = avatar.emoji || [...name.trim()][0]?.toUpperCase() || "?";
  return (
    <span
      aria-hidden
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border font-semibold ${SIZES[size]} ${className}`}
      style={{ backgroundColor: `${avatar.color}26`, borderColor: `${avatar.color}80`, color: avatar.color }}
    >
      {avatar.emoji || imageFailed ? label : (
        <Image
          src="/brand/capydesk-icon-flame.png"
          alt=""
          width={40}
          height={40}
          sizes={`${size === "sm" ? 24 : size === "md" ? 32 : 40}px`}
          className="size-full object-contain"
          onError={() => setImageFailed(true)}
        />
      )}
    </span>
  );
}
