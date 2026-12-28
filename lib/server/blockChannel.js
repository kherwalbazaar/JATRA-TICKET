/**
 * Server-side per-event block channel lookup.
 * Checks Supabase `settings` (`blockCategories__<eventId>`) first and falls
 * back to the global `block_categories` table when no per-event override exists.
 */
export async function getBlockChannelForEvent(supabaseClient, blockId, eventId = "") {
  const cleanBlock = String(blockId || "").trim().toUpperCase();
  if (!cleanBlock) return { data: null, error: null };

  const cleanEventId = String(eventId || "").trim();
  if (cleanEventId) {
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
            data: {
              id: cleanBlock,
              name: found.name || cleanBlock,
              online: found.online === true,
              counter: found.counter === true || found.online !== true,
              enabled: found.online === true,
            },
            error: null,
          };
        }
      }
    } catch {
      /* fall back to global block_categories */
    }
  }

  return supabaseClient
    .from("block_categories")
    .select("id, name, online, counter, enabled")
    .eq("id", cleanBlock)
    .maybeSingle();
}
