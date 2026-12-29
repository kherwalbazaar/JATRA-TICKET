"use client";

/**
 * Compact play date badge overlaid at the top-left corner of show/event banners,
 * showing the 3-letter uppercase month above the day number.
 */
export default function PlayDateCard({ month = "OCT", day = "22", size = "md" }) {
  const month3 = String(month || "OCT").trim().slice(0, 3).toUpperCase();
  const dayNum = String(day || "22").trim();

  const isSmall = size === "sm";

  return (
    <div
      className={`absolute top-1 left-1 z-10 ${
        isSmall ? "w-8 rounded-md" : "w-9 rounded-lg"
      } bg-white/95 backdrop-blur-xs overflow-hidden text-center shadow-md border border-white/80 pointer-events-none select-none`}
    >
      <div
        className={`bg-rose-600 text-white font-black leading-tight uppercase tracking-wider ${
          isSmall ? "text-[8px] py-[1px]" : "text-[8.5px] py-[2px]"
        }`}
      >
        {month3}
      </div>
      <div
        className={`${
          isSmall ? "text-xs py-0.5" : "text-sm py-0.5"
        } font-black text-slate-900 leading-none`}
      >
        {dayNum}
      </div>
    </div>
  );
}
