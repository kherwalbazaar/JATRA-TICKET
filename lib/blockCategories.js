import { readCatalog, subscribeCatalog, refreshCatalog } from "./catalogStore";
import { db, FIRESTORE_COLLECTIONS } from "./firebase";
import { supabase } from "./supabase";
import { doc, onSnapshot } from "firebase/firestore";

/**
 * Diagram block categories — per-event from Firestore `settings/blockCategories__<eventId>`
 * with fallback to global Supabase `block_categories`.
 *
 * Channel logic:
 *   Switch ON  -> Online selling (Green)
 *   Switch OFF -> Counter selling only (Yellow, not bookable online)
 */
export const DEFAULT_BLOCK_IDS = [
  "A1", "A2", "A3",
  "B1", "B2", "B3",
  "C1", "C2", "C3",
];

export function defaultBlockCategories() {
  return DEFAULT_BLOCK_IDS.map((id, idx) => ({
    id,
    name: id,
    enabled: false,
    online: false,
    counter: true,
    builtin: true,
    order: idx,
  }));
}

function normalizeSbCategories(rows) {
  if (!Array.isArray(rows) || !rows.length) return [];
  return rows.map((r) => {
    const isOnline = r.online === true;
    return {
      id: r.id,
      name: r.name || r.id,
      enabled: isOnline,
      online: isOnline,
      counter: r.counter === true || !isOnline,
      builtin: r.builtin ?? true,
      order: r.display_order ?? r.order ?? 0,
    };
  }).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/**
 * Live subscription to block categories, scoped to `eventId` when provided.
 *
 * Reads per-event config from Firestore (`settings/blockCategories__<eventId>`)
 * in real time and falls back to the global Supabase `block_categories` catalog
 * when the event has no custom per-event override yet.
 */
export function subscribeBlockCategories(callback, eventId = "") {
  if (typeof callback !== "function") return () => {};

  const cleanEventId = String(eventId || "").trim();
  const storageKey = cleanEventId ? `jatra_block_categories_v1__${cleanEventId}` : "";
  let lastJson = null;
  let hasPerEventOverride = false;

  const emitList = (rows) => {
    const list = rows && rows.length ? normalizeSbCategories(rows) : defaultBlockCategories();
    const json = JSON.stringify(list);
    if (json === lastJson) return;
    lastJson = json;
    if (storageKey && typeof window !== "undefined") {
      try {
        window.localStorage.setItem(storageKey, json);
      } catch {}
    }
    callback(list);
  };

  if (storageKey && typeof window !== "undefined") {
    try {
      const cached = JSON.parse(window.localStorage.getItem(storageKey) || "null");
      if (Array.isArray(cached) && cached.length) emitList(cached);
    } catch {}
  } else {
    emitList(readCatalog("block_categories") || []);
  }

  const unsubCatalog = subscribeCatalog("block_categories", (rows) => {
    if (!hasPerEventOverride) emitList(rows);
  });
  refreshCatalog("block_categories");

  let unsubPerEvent = () => {};
  let unsubSbSettings = null;
  if (cleanEventId) {
    // Also fetch per-event blockCategories__<eventId> from Supabase settings as fallback/mirror
    supabase
      .from("settings")
      .select("data")
      .eq("id", `blockCategories__${cleanEventId}`)
      .maybeSingle()
      .then(({ data }) => {
        const blocks = data?.data?.blocks;
        if (!hasPerEventOverride && Array.isArray(blocks) && blocks.length > 0) {
          hasPerEventOverride = true;
          emitList(blocks);
        }
      })
      .catch(() => {});

    try {
      unsubSbSettings = supabase
        .channel(`realtime:blockCategories:${cleanEventId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "settings",
            filter: `id=eq.blockCategories__${cleanEventId}`,
          },
          (payload) => {
            const blocks = payload?.new?.data?.blocks;
            if (Array.isArray(blocks) && blocks.length > 0) {
              hasPerEventOverride = true;
              emitList(blocks);
            }
          }
        )
        .subscribe();
    } catch {}

    try {
      unsubPerEvent = onSnapshot(
        doc(db, FIRESTORE_COLLECTIONS.SETTINGS, `blockCategories__${cleanEventId}`),
        (snap) => {
          const blocks = snap.exists() ? snap.data()?.blocks : null;
          if (Array.isArray(blocks) && blocks.length > 0) {
            hasPerEventOverride = true;
            emitList(blocks);
          } else {
            hasPerEventOverride = false;
            emitList(readCatalog("block_categories") || []);
          }
        },
        (err) => {
          console.warn("subscribeBlockCategories per-event notice:", err?.message);
        }
      );
    } catch (err) {
      console.warn("subscribeBlockCategories per-event setup error:", err?.message);
    }
  }

  return () => {
    unsubCatalog();
    unsubPerEvent();
    if (unsubSbSettings) {
      try {
        supabase.removeChannel(unsubSbSettings);
      } catch {}
    }
  };
}

const find = (cats, id) => (cats || []).find((c) => c.id === id);

/**
 * Returns true if block is actively enabled for online booking in Supabase.
 * If configured as counter-only (online === false), returns false.
 */
export function isBlockOnline(cats, id) {
  if (!cats || !cats.length) return false;
  const c = find(cats, id);
  if (!c) return false;
  return c.online === true;
}

/**
 * Returns true if block is restricted to Counter box-office sales only.
 */
export function isBlockCounter(cats, id) {
  const c = find(cats, id);
  if (!c) return true;
  return c.counter === true || c.online === false;
}

/** Custom display name from admin, falls back to the block id. */
export function blockDisplayName(cats, id) {
  const c = find(cats, id);
  return c && c.name ? c.name : id;
}

/** "Counter" when selling at counter, otherwise "Online". */
export function blockChannelText(cats, id) {
  return isBlockCounter(cats, id) ? "Counter" : "Online";
}

/**
 * Determines whether an event sells online ("online" -> "Live Booking")
 * or exclusively at the counter ("counter" -> "Counter Booking").
 *
 * When `seatBlockIds` is provided and non-empty, only blocks that actually
 * contain seats for that event are evaluated; otherwise all configured blocks
 * are checked.
 */
export function resolveBookingChannelMode(categories, seatBlockIds = []) {
  const cats = Array.isArray(categories) ? categories : [];
  const normalizedSeatBlocks = Array.isArray(seatBlockIds)
    ? [...new Set(seatBlockIds.map((b) => String(b || "").trim().toUpperCase()).filter(Boolean))]
    : [];

  let hasOnline = false;
  if (normalizedSeatBlocks.length > 0) {
    hasOnline = normalizedSeatBlocks.some((blockId) => {
      const match = cats.find((c) => String(c?.id || "").trim().toUpperCase() === blockId);
      return match ? match.online === true : false;
    });
  } else {
    hasOnline = cats.some((c) => c && c.online === true);
  }

  return {
    mode: hasOnline ? "online" : "counter",
    hasOnline,
    label: hasOnline ? "Live Booking" : "Counter Booking",
  };
}

const seatBlocksCache = new Map();
const SEAT_BLOCKS_TTL_MS = 30 * 1000;

async function fetchEventSeatBlockIds(eventId) {
  const cleanId = String(eventId || "").trim();
  if (!cleanId) return [];

  const cached = seatBlocksCache.get(cleanId);
  if (cached && Date.now() - cached.at < SEAT_BLOCKS_TTL_MS) {
    return cached.blocks;
  }

  if (cached?.inflight) return cached.inflight;

  const request = (async () => {
    try {
      const blockSet = new Set();
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("seats")
          .select("block_id")
          .eq("event_id", cleanId)
          .range(from, from + PAGE - 1);
        if (error) break;
        const rows = data || [];
        rows.forEach((r) => {
          const b = String(r?.block_id || "").trim().toUpperCase();
          if (b) blockSet.add(b);
        });
        if (rows.length < PAGE) break;
      }
      const blocks = [...blockSet];
      seatBlocksCache.set(cleanId, { at: Date.now(), blocks });
      return blocks;
    } catch {
      return cached?.blocks || [];
    }
  })();

  seatBlocksCache.set(cleanId, { at: cached?.at || 0, blocks: cached?.blocks || [], inflight: request });
  return request;
}

/**
 * Live subscription to an event's overall booking channel mode
 * ("Live Booking" if any block with seats sells online, "Counter Booking" if all sell at counter).
 */
export function subscribeEventBookingMode(eventId, callback) {
  if (typeof callback !== "function") return () => {};

  const cleanId = String(eventId || "").trim();
  let latestCats = [];
  let latestSeatBlocks = cleanId && seatBlocksCache.get(cleanId)?.blocks ? seatBlocksCache.get(cleanId).blocks : [];
  let lastKey = "";
  let active = true;

  const emit = () => {
    if (!active) return;
    const status = resolveBookingChannelMode(latestCats, latestSeatBlocks);
    const key = `${status.mode}|${status.label}`;
    if (key === lastKey) return;
    lastKey = key;
    callback(status);
  };

  const unsubCats = subscribeBlockCategories((cats) => {
    latestCats = cats || [];
    emit();
  }, cleanId);

  const loadSeats = () => {
    if (!cleanId) return;
    fetchEventSeatBlockIds(cleanId).then((blocks) => {
      if (!active) return;
      latestSeatBlocks = blocks;
      emit();
    });
  };
  loadSeats();

  const onFocus = () => {
    if (cleanId) {
      const entry = seatBlocksCache.get(cleanId);
      if (entry) entry.at = 0;
      loadSeats();
    }
    refreshCatalog("block_categories", { force: true });
  };

  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocus);
  }

  return () => {
    active = false;
    unsubCats();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
    }
  };
}
