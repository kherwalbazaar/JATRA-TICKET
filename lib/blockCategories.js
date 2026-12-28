import { readCatalog, subscribeCatalog, refreshCatalog } from "./catalogStore";
import { db, FIRESTORE_COLLECTIONS } from "./firebase";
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
  if (cleanEventId) {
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
