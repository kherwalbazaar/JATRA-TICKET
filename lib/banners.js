import { getCatalog, readCatalog, subscribeCatalog, refreshCatalog } from "./catalogStore";
import { isLogoUrl, getPartyKnownBanner, getEventExpiryInfo } from "./events";

function isBannerExpired(banner, eventMap) {
  if (!banner || typeof banner !== "object") return false;
  if (banner.is_active === false || banner.isActive === false) return true;

  const status = String(banner.status || "").toLowerCase();
  if (status === "expired" || status === "ended" || status === "past" || status === "completed" || status === "inactive") {
    return true;
  }

  const expiryDate =
    banner.expires_at ||
    banner.expiresAt ||
    banner.expiry_date ||
    banner.expiryDate ||
    banner.end_date ||
    banner.endDate ||
    banner.date;
  if (expiryDate || (banner.year && banner.month && (banner.day || banner.dayOfMonth))) {
    if (getEventExpiryInfo({ ...banner, date: expiryDate }).isExpired) return true;
  }

  const linkedEventId = banner.event_id || banner.eventId;
  if (linkedEventId && eventMap.has(String(linkedEventId))) {
    return getEventExpiryInfo(eventMap.get(String(linkedEventId))).isExpired;
  }
  return false;
}

function buildBanners(bannerRows = [], eventRows = []) {
  const eventMap = new Map(
    eventRows
      .filter((ev) => ev && (ev.id || ev.key))
      .map((ev) => [String(ev.id || ev.key), ev])
  );

  const valid = bannerRows.filter(
    (d) => !isLogoUrl(d.img || d.image || d.url) && !isBannerExpired(d, eventMap)
  );
  if (valid.length > 0) return valid.map((d) => ({ key: d.id, ...d }));

  const list = [];
  eventRows.forEach((ev) => {
    if (getEventExpiryInfo(ev).isExpired) return;
    const rawBanners = Array.isArray(ev.additional_banners) ? ev.additional_banners : [];
    const candidates = [
      ...rawBanners,
      !isLogoUrl(ev.poster) ? ev.poster : null,
      getPartyKnownBanner(ev.party_name),
    ].filter((b) => Boolean(b) && !isLogoUrl(b));

    [...new Set(candidates)].forEach((b, idx) => {
      list.push({
        key: `${ev.id}_${idx}`,
        img: b,
        eventId: ev.id,
        title: ev.event_title || ev.name,
      });
    });
  });
  return list;
}

export async function fetchBanners() {
  try {
    const [bannerRows, eventRows] = await Promise.all([
      getCatalog("banners"),
      getCatalog("events"),
    ]);
    return buildBanners(bannerRows || [], eventRows || []);
  } catch (err) {
    console.warn("fetchBanners catalog warning:", err?.message);
  }
  return [];
}

export function subscribeBanners(callback) {
  if (typeof callback !== "function") return () => {};

  let bannerRows = readCatalog("banners") || [];
  let eventRows = readCatalog("events") || [];
  let lastJson = null;

  const emit = () => {
    const list = buildBanners(bannerRows, eventRows);
    const json = JSON.stringify(list);
    if (json === lastJson) return;
    lastJson = json;
    callback(list);
  };

  const unsubBanners = subscribeCatalog("banners", (rows) => {
    bannerRows = rows || [];
    emit();
  });
  const unsubEvents = subscribeCatalog("events", (rows) => {
    eventRows = rows || [];
    emit();
  });

  if (bannerRows.length || eventRows.length) emit();
  refreshCatalog("banners");
  refreshCatalog("events");

  return () => {
    unsubBanners();
    unsubEvents();
  };
}
