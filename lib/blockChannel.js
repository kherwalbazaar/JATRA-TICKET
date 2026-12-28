import { db, FIRESTORE_COLLECTIONS } from "./firebase.js";
import { doc, getDoc } from "firebase/firestore";

/**
 * Look up a single block's channel state (online / counter) for a specific event.
 * Checks per-event settings in Firestore first, then Supabase settings,
 * and falls back to the global `block_categories` table.
 */
export async function getBlockChannelState(supabaseClient, blockId, eventId = "") {
  const cleanBlock = String(blockId || "").trim().toUpperCase();
  if (!cleanBlock) return null;

  const cleanEventId = String(eventId || "").trim();
  if (cleanEventId) {
    try {
      const snap = await getDoc(
        doc(db, FIRESTORE_COLLECTIONS.SETTINGS, `blockCategories__${cleanEventId}`)
      );
      if (snap.exists()) {
        const blocks = snap.data()?.blocks;
        if (Array.isArray(blocks) && blocks.length > 0) {
          const found = blocks.find(
            (b) => String(b?.id || "").trim().toUpperCase() === cleanBlock
          );
          if (found) {
            return {
              id: cleanBlock,
              name: found.name || cleanBlock,
              online: found.online === true,
              counter: found.counter === true || found.online !== true,
              enabled: found.online === true,
            };
          }
        }
      }
    } catch {
      /* ignore Firestore read error, fall back to Supabase */
    }

    try {
      const { data: settingRow } = await supabaseClient
        .from("settings")
        .select("data")
        .eq("id", `blockCategories__${cleanEventId}`)
        .maybeSingle();
      const blocks = settingRow?.data?.blocks;
      if (Array.isArray(blocks) && blocks.length > 0) {
        const found = blocks.find(
          (b) => String(b?.id || "").trim().toUpperCase() === cleanBlock
        );
        if (found) {
          return {
            id: cleanBlock,
            name: found.name || cleanBlock,
            online: found.online === true,
            counter: found.counter === true || found.online !== true,
            enabled: found.online === true,
          };
        }
      }
    } catch {
      /* ignore Supabase settings fallback */
    }
  }

  try {
    const { data, error } = await supabaseClient
      .from("block_categories")
      .select("id, name, online, counter, enabled")
      .eq("id", cleanBlock)
      .maybeSingle();
    if (!error && data) return data;
  } catch {
    /* ignore */
  }
  return null;
}
