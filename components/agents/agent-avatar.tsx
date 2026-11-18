"use client";

const SIZES = {
  sm: "size-6 text-xs",
  md: "size-8 text-sm",
  lg: "size-10 text-lg",
};

/** An agent's emoji (or initial) on its color. */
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
  const label = avatar.emoji || [...name.trim()][0]?.toUpperCase() || "?";
  return (
    <span
      aria-hidden
      className={`inline-flex shrink-0 items-center justify-center rounded-full border font-semibold ${SIZES[size]} ${className}`}
      style={{ backgroundColor: `${avatar.color}26`, borderColor: `${avatar.color}80`, color: avatar.color }}
    >
      {label}
    </span>
  );
}
