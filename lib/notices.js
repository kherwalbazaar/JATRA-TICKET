import { supabase } from "./supabase";
import { readCatalog, subscribeCatalog, refreshCatalog } from "./catalogStore";

export const DEFAULT_NOTICE_ITEMS = [
  {
    id: "default-1",
    text: "🎟️ Book tickets online & get instant QR code entry",
    linkUrl: "",
    isActive: true,
    order: 0,
  },
  {
    id: "default-2",
    text: "🔥 Limited seats available — book before it's full!",
    linkUrl: "",
    isActive: true,
    order: 1,
  },
  {
    id: "default-3",
    text: "🎭 Tonight's Jatra show starts at 11:00 PM",
    linkUrl: "",
    isActive: true,
    order: 2,
  },
  {
    id: "default-4",
    text: "📞 Need help? Reach out to our support team anytime",
    linkUrl: "/support",
    isActive: true,
    order: 3,
  },
];

export const DEFAULT_NOTICE_BAR_CONFIG = {
  enabled: true,
  badgeLabel: "Notice",
  speedSeconds: 90,
  items: DEFAULT_NOTICE_ITEMS,
};

/**
 * Only allow safe internal paths (/...) or http(s) URLs.
 */
export function sanitizeNoticeLink(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.startsWith("/") && !value.startsWith("//")) return value.slice(0, 300);
  if (/^https?:\/\//i.test(value)) return value.slice(0, 500);
  return "";
}

/**
 * Normalize raw database payload into a safe NoticeBarConfig.
 * When `raw` is null/undefined (no row saved in DB yet), returns defaults.
 */
export function shapeNoticeBarConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_NOTICE_BAR_CONFIG, items: [...DEFAULT_NOTICE_ITEMS] };
  }

  const badgeLabel = String(raw.badgeLabel ?? "Notice").trim().slice(0, 24) || "Notice";
  const parsedSpeed = Number(raw.speedSeconds);
  const speedSeconds = Number.isFinite(parsedSpeed)
    ? Math.min(180, Math.max(30, Math.round(parsedSpeed)))
    : 90;

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems
    .map((item, idx) => {
      if (!item || typeof item !== "object") return null;
      const text = String(item.text ?? "").trim().slice(0, 240);
      if (!text) return null;
      return {
        id: String(item.id || `notice-${idx + 1}`),
        text,
        linkUrl: sanitizeNoticeLink(item.linkUrl),
        isActive: item.isActive !== false,
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);

  return {
    enabled: raw.enabled !== false,
    badgeLabel,
    speedSeconds,
    items,
  };
}

export async function fetchNoticeBar() {
  try {
    const { data, error } = await supabase
      .from("settings")
      .select("data")
      .eq("id", "notice_bar")
      .maybeSingle();

    if (error) {
      console.warn("fetchNoticeBar warning:", error.message);
      return shapeNoticeBarConfig(null);
    }
    return shapeNoticeBarConfig(data?.data || null);
  } catch (err) {
    console.warn("fetchNoticeBar exception:", err?.message);
    return shapeNoticeBarConfig(null);
  }
}

export function subscribeNoticeBar(callback) {
  if (typeof callback !== "function") return () => {};

  let lastJson = null;
  const emit = (rawConfig) => {
    const shaped = shapeNoticeBarConfig(rawConfig || null);
    const json = JSON.stringify(shaped);
    if (json === lastJson) return;
    lastJson = json;
    callback(shaped);
  };

  const cached = readCatalog("notice_bar");
  if (Array.isArray(cached) && cached.length > 0) {
    emit(cached[0]);
  } else {
    // Emit defaults immediately so there is no layout flash before DB responds
    emit(null);
  }

  const unsubCatalog = subscribeCatalog("notice_bar", (rows) => {
    if (Array.isArray(rows) && rows.length > 0) {
      emit(rows[0]);
    }
  });

  // Always fetch fresh notices on mount and when tab regains focus
  const forceRefresh = () => refreshCatalog("notice_bar", { force: true });
  forceRefresh();

  const onVisibility = () => {
    if (document.visibilityState === "visible") forceRefresh();
  };

  let channel = null;
  if (typeof window !== "undefined") {
    window.addEventListener("focus", forceRefresh);
    document.addEventListener("visibilitychange", onVisibility);
    try {
      channel = supabase
        .channel("realtime:notice_bar")
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "settings",
            filter: "id=eq.notice_bar",
          },
          (payload) => {
            if (payload?.new?.data) {
              emit(payload.new.data);
              forceRefresh();
            } else if (payload?.eventType === "DELETE") {
              emit(null);
            }
          }
        )
        .subscribe();
    } catch {
      // Realtime optional; focus/visibility refresh still keeps it synced
    }
  }

  return () => {
    unsubCatalog();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", forceRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    }
    if (channel) {
      try {
        supabase.removeChannel(channel);
      } catch {
        // ignore cleanup error
      }
    }
  };
}
