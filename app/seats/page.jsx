"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import ChairSvg from "../components/ChairSvg";
import UserSeatGrid from "../components/UserSeatGrid";
import MovingSpotlights from "../components/MovingSpotlights";
import BannerImage from "../components/BannerImage";
import { subscribeSeats, BLOCK_GROUPS, holdSeat, releaseSeatHold, getHoldSessionId } from "../../lib/seats";
import { fetchEvents, subscribeEvents, subscribeAdminActiveEventId, getEventExpiryInfo } from "../../lib/events";
import {
  subscribeBlockCategories,
  isBlockOnline,
} from "../../lib/blockCategories";
import { getSavedCustomerProfile } from "../../lib/supabase";
import { getPriceForRow, subscribeTicketTypes } from "../../lib/ticketTypes";
import {
  BlockLabels,
  BLOCK_LABEL_LAYOUT,
  diagramBlockLabel,
  diagramBlockPriceText,
  isBlockSoldOut,
  blockStatusText,
  blockStatusColor,
} from "../components/BlockCategoryDiagram";
import LoginRequiredModal from "../components/LoginRequiredModal";

const EVENT_ID_KEY = "jatra:eventId";
const HOLD_KEY = "jatra:seatHold";

function roundedPolygon(pointsStr, radius = 10) {
  const pts = pointsStr.trim().split(/\s+/).map((p) => {
    const parts = p.split(",").map(Number);
    return { x: parts[0], y: parts[1] };
  });
  const n = pts.length;
  let d = "";
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const vPrev = { x: prev.x - curr.x, y: prev.y - curr.y };
    const lenPrev = Math.hypot(vPrev.x, vPrev.y);
    const vNext = { x: next.x - curr.x, y: next.y - curr.y };
    const lenNext = Math.hypot(vNext.x, vNext.y);
    const r = Math.min(radius, lenPrev / 2, lenNext / 2);
    const start = {
      x: (curr.x + (vPrev.x / lenPrev) * r).toFixed(1),
      y: (curr.y + (vPrev.y / lenPrev) * r).toFixed(1),
    };
    const end = {
      x: (curr.x + (vNext.x / lenNext) * r).toFixed(1),
      y: (curr.y + (vNext.y / lenNext) * r).toFixed(1),
    };
    if (i === 0) {
      d += `M ${start.x},${start.y} `;
    } else {
      d += `L ${start.x},${start.y} `;
    }
    d += `Q ${curr.x},${curr.y} ${end.x},${end.y} `;
  }
  return d + "Z";
}

function SeatSelectionContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const eventIdParam = searchParams.get("eventId") || "";
  const blockParam = searchParams.get("block") || "";
  const selectEventParam = searchParams.get("selectEvent") === "1";
  const [eventId, setEventId] = useState(eventIdParam);
  const [eventName, setEventName] = useState(searchParams.get("event") || "Event");
  const [currentEventData, setCurrentEventData] = useState(null);
  const [eventOptions, setEventOptions] = useState([]);
  const [upcomingEvents, setUpcomingEvents] = useState([]);
  const [showEventList, setShowEventList] = useState(selectEventParam);
  const [showAllUpcoming, setShowAllUpcoming] = useState(false);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selected, setSelected] = useState([]);
  const [activeBlock, setActiveBlock] = useState(blockParam || (selectEventParam ? null : "B1"));
  const [showSeatPanel, setShowSeatPanel] = useState(true);
  const [showBlockSelector, setShowBlockSelector] = useState(true);
  const [clickedFromMap, setClickedFromMap] = useState(!!blockParam);
  // The event banner stays visible until the shopper actually taps a block,
  // even though the page opens pre-pointed at B1.
  const [blockTapped, setBlockTapped] = useState(false);
  const [seatsByBlock, setSeatsByBlock] = useState({});
  const [loading, setLoading] = useState(true);
  const [eventReady, setEventReady] = useState(!!eventIdParam);
  const [blockCats, setBlockCats] = useState([]);
  const [ticketTypes, setTicketTypes] = useState([]);
  const [adminActiveEventId, setAdminActiveEventId] = useState("");
  const [counterNotice, setCounterNotice] = useState("");
  const [seatCollisionNotice, setSeatCollisionNotice] = useState("");
  const [showLoginModal, setShowLoginModal] = useState(false);
  const seatGridRef = useRef(null);
  const allEventsRef = useRef([]);
  const prevAdminEventIdRef = useRef(null);

  // Follow the Admin Header's active event selection & per-event block config in real time
  useEffect(() => subscribeAdminActiveEventId(setAdminActiveEventId), []);
  useEffect(() => subscribeBlockCategories((cats) => setBlockCats(cats), eventId), [eventId]);
  useEffect(() => subscribeTicketTypes(setTicketTypes, eventId), [eventId]);

  const isOnlineBlock = (id) => isBlockOnline(blockCats, id);
  const blockLabel = (id) => diagramBlockLabel(blockCats, id);
  const isActiveBlockCounter = Boolean(
    activeBlock && blockCats.length > 0 && !isOnlineBlock(activeBlock)
  );

  // If currently active block is switched to counter-only via Supabase Realtime,
  // clear any selected online holds and keep the block visible in read-only mode.
  useEffect(() => {
    if (activeBlock && blockCats.length > 0 && !isOnlineBlock(activeBlock)) {
      if (selected.length > 0) {
        selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
        setSelected([]);
        setCounterNotice("This block is available for counter booking only. Seat rows are view-only.");
        setTimeout(() => setCounterNotice(""), 5000);
      }
    }
  }, [activeBlock, blockCats, eventId]);
  const renderBlockLabels = (id) => (
    <BlockLabels
      layout={BLOCK_LABEL_LAYOUT[id]}
      name={blockLabel(id)}
      status={blockStatusText(id, seatsByBlock)}
      statusFill={blockStatusColor(id, seatsByBlock)}
      price={diagramBlockPriceText(id, seatsByBlock, ticketTypes)}
    />
  );
  // Selected block gets an amber outline; every other block fades back.
  const activeStroke = (id) => (activeBlock === id ? "#fbbf24" : "#38bdf8");
  const activeWidth = (id) => (activeBlock === id ? 5 : 1.5);
  const blockClass = (id) =>
    `block-path ${activeBlock === id ? "block-active" : ""} ${
      activeBlock && activeBlock !== id ? "block-dim" : ""
    }`;
  // Diagram block colours: fully sold out (booked or fresh holds) → red,
  // Counter → yellow, Online → green.
  const blockFill = (id) => {
    if (isBlockSoldOut(id, seatsByBlock)) return "#ef4444";
    return isOnlineBlock(id) ? "#16a34a" : "#d97706";
  };

  const findSeatInBlock = (blockId, key) => {
    const list = seatsByBlock[blockId] || [];
    return list.find(
      (s) =>
        s.id === key ||
        s.seatLabel === key ||
        `${s.rowId}-${s.seatNumber}` === key ||
        `${s.rowId}${s.seatNumber}` === key
    );
  };

  const findFsSeat = (blockId, key) => findSeatInBlock(blockId, key);

  const getSeatRealPrice = useCallback(
    (key) => {
      const fs = findSeatInBlock(activeBlock, key);
      if (fs?.price != null && Number(fs.price) > 50) return Number(fs.price);
      const rowId =
        fs?.rowId ||
        String(key).split("-")[1] ||
        String(key).replace(/\d+$/, "");
      return getPriceForRow(rowId, ticketTypes);
    },
    [activeBlock, seatsByBlock, ticketTypes]
  );

  const selectedTotal = (selected || []).reduce(
    (sum, k) => sum + getSeatRealPrice(k),
    0
  );

  const seatPrice =
    selected.length > 0
      ? Math.round(selectedTotal / selected.length)
      : (seatsByBlock[activeBlock] || []).find((s) => s.price != null && Number(s.price) > 50)?.price ||
        getPriceForRow("A");

  const getSelectedRowLetters = () => {
    if (!selected.length) return "";
    const letters = selected.map((key) => {
      const fs = findSeatInBlock(activeBlock, key);
      if (fs?.rowId) return fs.rowId;
      return String(key).split("-")[0] || String(key).replace(/\d+$/, "");
    });
    return [...new Set(letters)].join(", ");
  };
  const selectedRows = getSelectedRowLetters();

  // Live seat subscription — any change in the admin panel (new rows,
  // bookings, cancellations) streams straight into this grid without a refresh.
  useEffect(() => {
    if (!eventId) return;
    setLoading(true);
    let firstSnapshot = true;
    const unsubscribe = subscribeSeats(eventId, (seats) => {
      setSeatsByBlock(seats);
      if (firstSnapshot) {
        firstSnapshot = false;
        setLoading(false);
      }
    });
    return () => unsubscribe();
  }, [eventId]);

  // Auto-select first online block with seats (or first block with seats for view-only) if none is selected
  useEffect(() => {
    if (!activeBlock && blockCats.length > 0 && Object.keys(seatsByBlock).length > 0) {
      const blocksWithSeats = Object.keys(seatsByBlock).filter(
        (b) => (seatsByBlock[b] || []).length > 0
      );
      const preferred =
        (blocksWithSeats.includes("B1") && isOnlineBlock("B1") ? "B1" : null) ||
        blocksWithSeats.find((b) => isOnlineBlock(b)) ||
        blocksWithSeats[0];
      if (preferred) {
        setActiveBlock(preferred);
        setShowSeatPanel(true);
        setShowBlockSelector(true);
        setClickedFromMap(true);
      }
    }
  }, [seatsByBlock, activeBlock, blockCats]);

  // Subscribe to upcoming events in real time for the event picker & switcher
  useEffect(() => {
    try {
      const unsub = subscribeEvents((list) => {
        if (!Array.isArray(list)) return;
        allEventsRef.current = list;
        const activeList = list.filter((e) => e?.key && !getEventExpiryInfo(e).isExpired);
        setUpcomingEvents(activeList);
        setEventOptions(
          activeList.map((e) => ({ id: e.key, name: e.name || e.eventTitle || e.key }))
        );
        setEventsLoading(false);
      });
      return () => unsub();
    } catch {
      return () => {};
    }
  }, []);

  // Resolve event and event details
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let saved = "";
      try {
        saved = window.localStorage.getItem(EVENT_ID_KEY) || "";
      } catch (error) {
        saved = "";
      }
      const targetId = eventId || eventIdParam || adminActiveEventId || saved;

      try {
        const list = await fetchEvents();
        if (cancelled) return;
        allEventsRef.current = list;
        const activeList = list.filter((e) => e?.key && !getEventExpiryInfo(e).isExpired);
        setUpcomingEvents(activeList);
        const opts = activeList.map((e) => ({ id: e.key, name: e.name || e.eventTitle || e.key }));
        setEventOptions(opts);

        if (!showEventList) {
          const matched =
            list.find((e) => e.key === targetId || e.id === targetId) ||
            (adminActiveEventId
              ? activeList.find((e) => e.key === adminActiveEventId || e.id === adminActiveEventId)
              : null) ||
            activeList[0] ||
            list[0];
          if (matched) {
            setCurrentEventData(matched);
            const resolvedId = matched.key || matched.id;
            if (!eventId) {
              setEventId(resolvedId);
              setEventName(matched.name || matched.eventTitle || "Event");
              try {
                window.localStorage.setItem(EVENT_ID_KEY, resolvedId);
              } catch (error) {
                /* ignore */
              }
            }
          }
        }
      } catch (error) {
        console.error("Error loading events for seat map:", error);
      } finally {
        if (!cancelled) {
          setEventsLoading(false);
          setEventReady(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [eventIdParam, eventId, adminActiveEventId, showEventList]);

  // Live switch when the Admin Header switches the active event
  useEffect(() => {
    const prev = prevAdminEventIdRef.current;
    prevAdminEventIdRef.current = adminActiveEventId;
    if (!adminActiveEventId || showEventList) return;
    const switchedLive = prev !== null && prev !== adminActiveEventId;
    const needsInitial = !eventIdParam && !eventId;
    if (!switchedLive && !needsInitial) return;

    (async () => {
      let list = allEventsRef.current;
      if (!list || !list.length) {
        list = await fetchEvents().catch(() => []);
        allEventsRef.current = list;
      }
      const matched = list.find(
        (e) =>
          (e.key === adminActiveEventId || e.id === adminActiveEventId) &&
          !getEventExpiryInfo(e).isExpired
      );
      if (!matched) return;
      const nextId = matched.key || matched.id;
      if (nextId === eventId) return;

      selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
      setEventId(nextId);
      setEventName(matched.name || matched.eventTitle || "Event");
      setCurrentEventData(matched);
      setSelected([]);
      setActiveBlock(null);
      setBlockTapped(false);
      setShowBlockSelector(true);
      setClickedFromMap(false);
      setSeatsByBlock({});
      try {
        window.localStorage.setItem(EVENT_ID_KEY, nextId);
      } catch {}
    })();
  }, [adminActiveEventId, eventIdParam, eventId, showEventList]);

  // No event could be resolved → stop the loading state
  useEffect(() => {
    if (eventReady && !eventId) setLoading(false);
  }, [eventReady, eventId]);

  const selectEventForSeating = (matched, fallbackId = "", fallbackName = "Event") => {
    if (eventId && activeBlock && selected.length > 0) {
      selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
    }
    const nextId = matched?.key || matched?.id || fallbackId;
    const nextName = matched?.name || matched?.eventTitle || fallbackName;
    setEventId(nextId);
    setEventName(nextName);
    if (matched) setCurrentEventData(matched);
    setSelected([]);
    setActiveBlock(null);
    setBlockTapped(false);
    setShowBlockSelector(true);
    setClickedFromMap(false);
    setSeatsByBlock({});
    setShowEventList(false);
    try {
      window.localStorage.setItem(EVENT_ID_KEY, nextId);
    } catch (error) {
      /* ignore */
    }
    window.history.replaceState(
      null,
      "",
      `/seats?event=${encodeURIComponent(nextName)}&eventId=${encodeURIComponent(nextId)}`
    );
  };

  const chooseEvent = (opt) => {
    const matched = allEventsRef.current.find((e) => e.key === opt.id || e.id === opt.id) || null;
    selectEventForSeating(matched, opt.id, opt.name);
  };

  const toggleSeat = useCallback((key, seatObj, isCollision = false) => {
    if (isCollision) {
      setSelected((prev) => prev.filter((k) => k !== key));
      setSeatCollisionNotice(
        "This seat has just been reserved by another customer. Please select another seat."
      );
      setTimeout(() => setSeatCollisionNotice(""), 5000);
      return;
    }
    const profile = getSavedCustomerProfile();
    if (!profile || !profile.full_name) {
      setShowLoginModal(true);
      return;
    }
    if (!activeBlock || !isOnlineBlock(activeBlock)) {
      setCounterNotice("This block is available for counter booking only. Please select another block.");
      setTimeout(() => setCounterNotice(""), 4500);
      return;
    }
    const fs = findFsSeat(activeBlock, key);
    const st = String(fs?.status || "").toLowerCase();
    const sid = getHoldSessionId();
    if (fs && (st === "booked" || st === "locked" || st === "sold")) {
      setSeatCollisionNotice(
        "This seat has just been reserved by another customer. Please select another seat."
      );
      setTimeout(() => setSeatCollisionNotice(""), 5000);
      return;
    }
    // Reserved by another session (someone else mid-checkout) → blocked.
    if (fs && st === "reserved" && fs.reservedBy && fs.reservedBy !== sid) {
      setSeatCollisionNotice(
        "This seat has just been reserved by another customer. Please select another seat."
      );
      setTimeout(() => setSeatCollisionNotice(""), 5000);
      return;
    }
    const removing = selected.includes(key);
    if (!removing && selected.length >= 10) return;

    if (removing) {
      setSelected((prev) => prev.filter((k) => k !== key));
      releaseSeatHold(eventId, activeBlock, key);
    } else {
      setSelected((prev) => (prev.includes(key) ? prev : [...prev, key]));
      holdSeat(eventId, activeBlock, key).then((res) => {
        if (res && res.success === false) {
          setSelected((prev) => prev.filter((k) => k !== key));
          setSeatCollisionNotice(
            res.message ||
              "This seat has just been reserved by another customer. Please select another seat."
          );
          setTimeout(() => setSeatCollisionNotice(""), 5000);
        }
      });
    }
  }, [activeBlock, selected, eventId, seatsByBlock, blockCats]);

  const handleBlockSelect = (blockId) => {
    if (activeBlock !== blockId && selected.length > 0) {
      selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
      setSelected([]);
    }
    if (!isOnlineBlock(blockId)) {
      setCounterNotice("Counter selling block — seat rows are view-only. Select a green Online block to book.");
      setTimeout(() => setCounterNotice(""), 4500);
    }
    setActiveBlock(blockId);
    setBlockTapped(true);
    setShowSeatPanel(true);
    setClickedFromMap(true);
    setShowBlockSelector(true);

    setTimeout(() => {
      seatGridRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  };

  // Persist the in-progress hold so navigating back to this page restores the
  // selection (seats stay reserved for this session until paid or expired).
  useEffect(() => {
    if (!eventReady || !eventId || showEventList) return;
    try {
      if (selected.length && activeBlock) {
        window.sessionStorage.setItem(
          HOLD_KEY,
          JSON.stringify({ eventId, block: activeBlock, keys: selected })
        );
      } else {
        window.sessionStorage.removeItem(HOLD_KEY);
      }
    } catch (e) {
      /* ignore */
    }
  }, [selected, activeBlock, eventId, eventReady]);

  useEffect(() => {
    if (!eventReady || !eventId || showEventList) return;
    try {
      const raw = window.sessionStorage.getItem(HOLD_KEY);
      if (!raw) return;
      const h = JSON.parse(raw);
      if (h?.eventId === eventId && h?.block && Array.isArray(h.keys) && h.keys.length) {
        setActiveBlock(h.block);
        setSelected(h.keys);
        setShowSeatPanel(true);
        setShowBlockSelector(true);
        setClickedFromMap(true);
      }
    } catch (e) {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventReady]);

  // Give the holds back when the tab/page actually closes (abandoned checkout).
  useEffect(() => {
    const releaseAll = () => {
      try {
        const raw = window.sessionStorage.getItem(HOLD_KEY);
        if (!raw) return;
        const h = JSON.parse(raw);
        if (h?.eventId && h?.block && Array.isArray(h.keys)) {
          h.keys.forEach((k) => releaseSeatHold(h.eventId, h.block, k));
        }
        window.sessionStorage.removeItem(HOLD_KEY);
      } catch (e) {
        /* ignore */
      }
    };
    window.addEventListener("pagehide", releaseAll);
    return () => window.removeEventListener("pagehide", releaseAll);
  }, []);

  const getAvailableBlocks = () => {
    const fsBlocks = Object.keys(seatsByBlock)
      .filter((b) => (seatsByBlock[b] || []).length > 0)
      .sort();
    // Venue layout (same as the map) + any extra blocks admin created
    const all = {
      rightSide: [
        ...new Set([...BLOCK_GROUPS.rightSide, ...fsBlocks.filter((b) => /^A/i.test(b))]),
      ],
      frontCenter: [
        ...new Set([...BLOCK_GROUPS.frontCenter, ...fsBlocks.filter((b) => /^B/i.test(b))]),
      ],
      leftSide: [
        ...new Set([...BLOCK_GROUPS.leftSide, ...fsBlocks.filter((b) => /^C/i.test(b))]),
      ],
    };
    const extra = fsBlocks.filter(
      (b) =>
        !all.rightSide.includes(b) &&
        !all.frontCenter.includes(b) &&
        !all.leftSide.includes(b)
    );
    if (extra.length) all.frontCenter = [...all.frontCenter, ...extra];

    // Show all blocks that have committee-created seats (both Online & Counter) or are enabled online.
    const hasSeatsOrOnline = (b) => (seatsByBlock[b] || []).length > 0 || isOnlineBlock(b);
    all.rightSide = all.rightSide.filter(hasSeatsOrOnline);
    all.frontCenter = all.frontCenter.filter(hasSeatsOrOnline);
    all.leftSide = all.leftSide.filter(hasSeatsOrOnline);

    if (!activeBlock) return all;

    // Always show only the section of the selected block (A = right, B = front, C = left)
    const letter = String(activeBlock).trim().charAt(0).toUpperCase();
    const section =
      letter === "A" ? "rightSide" : letter === "B" ? "frontCenter" : letter === "C" ? "leftSide" : null;
    if (!section) return all;

    return {
      rightSide: section === "rightSide" ? all.rightSide : [],
      frontCenter: section === "frontCenter" ? all.frontCenter : [],
      leftSide: section === "leftSide" ? all.leftSide : [],
    };
  };

  const getBlockStats = (blockId) => {
    const fsSeats = seatsByBlock[blockId] || [];
    const available = fsSeats.filter(
      (s) => !s.status || s.status === "available"
    ).length;
    return { total: fsSeats.length, available };
  };

  // Group seats by row for data-driven rendering
  const getFsRows = (blockId) => {
    const list = seatsByBlock[blockId] || [];
    if (!list.length) return null;
    const byRow = {};
    list.forEach((s) => {
      const rid = s.rowId || "A";
      if (!byRow[rid]) byRow[rid] = [];
      byRow[rid].push(s);
    });
    return Object.keys(byRow)
      .sort()
      .map((rid) => ({
        id: rid,
        seats: byRow[rid].sort(
          (a, b) =>
            (a.displayIndex ?? a.seatNumber ?? 0) -
            (b.displayIndex ?? b.seatNumber ?? 0)
        ),
      }));
  };

  const expiryInfo = getEventExpiryInfo(
    currentEventData || {
      date: searchParams.get("date"),
      time: searchParams.get("time"),
    }
  );

  if (!showEventList && expiryInfo.isExpired) {
    return (
      <div className="min-h-screen bg-[#f8faff] flex flex-col items-center justify-center p-6 text-center text-slate-800">
        <div className="w-16 h-16 rounded-full bg-rose-100 flex items-center justify-center text-rose-600 text-3xl mb-4 shadow-xs">
          <i className="fa-solid fa-calendar-xmark" />
        </div>
        <h2 className="text-xl font-black text-slate-900 font-brand">Event Expired</h2>
        <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-2.5 mt-3 max-w-sm">
          <p className="text-xs font-black text-rose-700">
            This event is expired on date {expiryInfo.formattedDate}
          </p>
        </div>
        <p className="text-xs text-slate-500 mt-2 max-w-sm font-medium">
          Ticket bookings and seat selection are closed for completed shows.
        </p>
        <button
          onClick={() => router.push("/events")}
          className="mt-6 bg-[#12193b] hover:bg-[#1a2350] text-white font-extrabold text-xs py-3 px-6 rounded-xl shadow-md transition-all active:scale-95"
        >
          View Upcoming Events
        </button>
      </div>
    );
  }

  return (
    <div className="bg-slate-900 min-h-screen text-slate-800 antialiased selection:bg-rose-500 selection:text-white">
      <style jsx>{`
        .block-path {
          cursor: pointer;
          transition: all 0.2s ease-in-out;
        }
        .block-path:hover {
          filter: drop-shadow(0 0 10px rgba(56, 189, 248, 1));
          opacity: 0.95;
        }
        .block-path text {
          stroke: none !important;
        }
        .block-dim {
          opacity: 0.4;
        }
        .block-active {
          filter: drop-shadow(0 0 14px rgba(251, 191, 36, 0.95));
          animation: pulse-glow 2s infinite ease-in-out;
        }
        @keyframes pulse-glow {
          0%, 100% {
            filter: brightness(1) drop-shadow(0 0 14px rgba(251, 191, 36, 0.85));
          }
          50% {
            filter: brightness(1.18) drop-shadow(0 0 22px rgba(251, 191, 36, 1));
          }
        }
      `}</style>
      <div className="bg-[#f8faff] min-h-screen relative pb-28 shadow-2xl flex flex-col overflow-hidden">
        <button
          onClick={() => {
            if (selectEventParam && !showEventList) {
              setShowEventList(true);
              return;
            }
            router.back();
          }}
          aria-label="Go back"
          className="absolute top-4 left-4 z-50 w-10 h-10 flex items-center justify-center rounded-xl bg-white text-slate-700 shadow-md border border-slate-200 text-sm active:scale-95 transition-transform"
        >
          <i className="fa-solid fa-arrow-left" />
        </button>

        <div className="flex-1 p-4 space-y-4">
          {showEventList ? (
            <div className="space-y-3 pt-1">
              <div className="pl-12 pr-1">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-black text-slate-900 font-brand leading-tight">
                      Upcoming Events
                    </h2>
                    <p className="text-xs text-slate-500 font-medium">
                      Select an event to view details &amp; open its seating map
                    </p>
                  </div>
                  {upcomingEvents.length > 0 && (
                    <span className="bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-black px-2.5 py-1 rounded-full whitespace-nowrap">
                      {Math.min(upcomingEvents.length, showAllUpcoming ? upcomingEvents.length : 5)} of {upcomingEvents.length} Shows
                    </span>
                  )}
                </div>
              </div>

              {eventsLoading && upcomingEvents.length === 0 ? (
                <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center shadow-xs">
                  <div className="w-8 h-8 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin mx-auto mb-3" />
                  <p className="text-xs font-bold text-slate-600">Loading upcoming events...</p>
                </div>
              ) : upcomingEvents.length === 0 ? (
                <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center shadow-xs space-y-2">
                  <i className="fa-regular fa-calendar-xmark text-3xl text-slate-400" />
                  <h3 className="text-sm font-black text-slate-900 font-brand">No Upcoming Events</h3>
                  <p className="text-xs text-slate-500 font-medium">
                    All scheduled shows have ended or none are published yet.
                  </p>
                  <button
                    type="button"
                    onClick={() => router.push("/events")}
                    className="mt-2 bg-[#12193b] text-white text-xs font-extrabold px-4 py-2 rounded-xl"
                  >
                    Browse All Events
                  </button>
                </div>
              ) : (
                <div className="space-y-3 pt-1">
                  {(showAllUpcoming ? upcomingEvents : upcomingEvents.slice(0, 5)).map((ev, idx) => {
                    const displayTitle = ev.organizationName || ev.name || ev.eventTitle || "Jatra Show";
                    const storyLine = ev.title && ev.title !== displayTitle ? ev.title : "";
                    const evLocation = ev.committeeLocation || ev.location || ev.venue || "Mayurbhanj, Odisha";
                    const evEntry = ev.entryTime || ev.entry_time || "9:00 PM";
                    const evStart = ev.startTime || ev.start_time || ev.time || "11:00 PM";

                    return (
                      <div
                        key={ev.key || ev.id || idx}
                        onClick={() => selectEventForSeating(ev)}
                        className="bg-white rounded-2xl border border-slate-200/90 shadow-sm hover:border-indigo-400 hover:shadow-md overflow-hidden cursor-pointer active:scale-[0.99] transition-all"
                      >
                        <div className="relative w-full aspect-[16/9] max-h-44 bg-slate-900 overflow-hidden">
                          <BannerImage
                            src={ev.banner}
                            alt={displayTitle}
                            className="w-full h-full object-fill block"
                          />
                          <div className="absolute top-2.5 right-2.5 flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full blink-live shadow-sm">
                            <span className="w-1.5 h-1.5 rounded-full bg-current animate-ping" />
                            <span>Live Booking</span>
                          </div>
                        </div>

                        <div className="p-3.5 flex items-center gap-3">
                          <div className="flex-shrink-0 w-16 bg-rose-50 border border-rose-200 rounded-xl overflow-hidden text-center shadow-xs">
                            <div className="bg-rose-600 text-white font-extrabold text-[10px] py-0.5 uppercase tracking-wider">
                              {ev.month}
                            </div>
                            <div className="text-xl font-black text-slate-900 leading-none py-1">
                              {ev.day}
                            </div>
                            <div className="text-[10px] font-bold text-slate-600 pb-1">
                              {ev.year}
                            </div>
                          </div>

                          <div className="flex-1 min-w-0 space-y-1">
                            <h3 className="text-sm font-black text-slate-900 font-brand truncate">
                              {displayTitle}
                            </h3>
                            {storyLine && (
                              <p className="text-[11px] font-bold text-rose-600 truncate">
                                <i className="fa-solid fa-masks-theater text-[10px] mr-1" />
                                {storyLine}
                              </p>
                            )}
                            <div className="flex items-center gap-1.5 text-[11px] text-slate-700 font-semibold">
                              <i className="fa-solid fa-user-group text-indigo-500 text-[10px] flex-shrink-0" />
                              <span className="truncate">{ev.partyName || "Party TBD"}</span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-slate-600 font-semibold">
                              <i className="fa-solid fa-location-dot text-rose-500 text-[10px] flex-shrink-0" />
                              <span className="truncate">{evLocation}</span>
                            </div>
                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <span className="text-[10px] font-bold text-indigo-900 flex items-center gap-1 truncate">
                                <i className="fa-regular fa-clock text-indigo-600 text-[10px]" />
                                Entry {evEntry} • Start {evStart}
                              </span>
                              <span className="bg-gradient-to-r from-rose-500 to-pink-600 text-white text-[10px] font-extrabold px-2.5 py-1 rounded-lg whitespace-nowrap flex items-center gap-1 shadow-xs">
                                Select <i className="fa-solid fa-arrow-right text-[9px]" />
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {upcomingEvents.length > 5 && (
                    <button
                      type="button"
                      onClick={() => setShowAllUpcoming((prev) => !prev)}
                      className="w-full py-2.5 rounded-xl bg-white border border-slate-200 text-indigo-700 font-extrabold text-xs shadow-xs hover:bg-indigo-50 transition-colors"
                    >
                      {showAllUpcoming
                        ? "Show Fewer Events"
                        : `View All ${upcomingEvents.length} Upcoming Events`}
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
          <>
          {/* Block Selection Map */}
          <div className="w-full bg-transparent p-0 space-y-2">
            <div className="flex items-center justify-end gap-2 pl-12 mb-1 min-h-[36px]">
              {upcomingEvents.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowEventList(true)}
                  className="text-[11px] font-extrabold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-3 py-1.5 rounded-full flex items-center gap-1.5 transition-colors active:scale-95"
                >
                  <i className="fa-solid fa-calendar-days text-[10px]" />
                  <span>Change Event ({upcomingEvents.length})</span>
                </button>
              )}
            </div>

            {eventOptions.length > 1 && (
              <div className="flex flex-wrap justify-center gap-2 mb-3">
                {eventOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => chooseEvent(opt)}
                    className={`text-[10px] font-black uppercase tracking-wide px-3 py-1.5 rounded-full border transition-all ${
                      eventId === opt.id
                        ? "bg-sky-500 border-sky-300 text-white"
                        : "bg-white border-slate-300 text-slate-700 shadow-xs"
                    }`}
                  >
                    {opt.name}
                  </button>
                ))}
              </div>
            )}
            <h2 className="text-center text-lg font-black text-slate-900 font-brand mb-1">
              {eventName} - Seating Map
            </h2>
            <p className="text-center text-slate-500 text-xs mb-3">
              Click on any block (especially <span className="text-emerald-600 font-semibold">Block B1</span>) to view and book seats
            </p>
            {currentEventData && (
              <div className="w-full rounded-2xl overflow-hidden border border-slate-200 shadow-sm bg-white mb-3">
                {!blockTapped && currentEventData.banner && (
                  <div className="w-full bg-slate-100">
                    <BannerImage
                      src={currentEventData.banner}
                      alt={eventName}
                      className="w-full h-auto object-contain max-h-64 block mx-auto"
                    />
                  </div>
                )}
                <div className="p-3 flex items-center gap-3">
                  <div className="flex-shrink-0 w-14 bg-rose-50 border border-rose-200 rounded-xl overflow-hidden text-center">
                    <div className="bg-rose-600 text-white font-extrabold text-[9px] py-0.5 uppercase tracking-wider">
                      {currentEventData.month}
                    </div>
                    <div className="text-lg font-black text-slate-900 leading-none py-1">
                      {currentEventData.day}
                    </div>
                    <div className="text-[9px] font-bold text-slate-600 pb-1">
                      {currentEventData.year}
                    </div>
                  </div>
                  <div className="flex-1 min-w-0 space-y-0.5">
                    <h3 className="text-sm font-black text-slate-900 font-brand truncate">
                      {currentEventData.organizationName || currentEventData.name || eventName}
                    </h3>
                    {currentEventData.title &&
                      currentEventData.title !== (currentEventData.organizationName || currentEventData.name) && (
                        <p className="text-[11px] font-bold text-rose-600 truncate">
                          <i className="fa-solid fa-masks-theater text-[10px] mr-1" />
                          {currentEventData.title}
                        </p>
                      )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-700 font-semibold">
                      {currentEventData.partyName && (
                        <span className="flex items-center gap-1 truncate">
                          <i className="fa-solid fa-user-group text-indigo-500 text-[10px]" />
                          {currentEventData.partyName}
                        </span>
                      )}
                      {(currentEventData.committeeLocation || currentEventData.location || currentEventData.venue) && (
                        <span className="flex items-center gap-1 truncate">
                          <i className="fa-solid fa-location-dot text-rose-500 text-[10px]" />
                          {currentEventData.committeeLocation || currentEventData.location || currentEventData.venue}
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] font-bold text-indigo-900 flex items-center gap-1">
                      <i className="fa-regular fa-clock text-indigo-600 text-[10px]" />
                      Entry {currentEventData.entryTime || "9:00 PM"} • Start {currentEventData.startTime || currentEventData.time || "11:00 PM"}
                    </p>
                  </div>
                </div>
              </div>
            )}
            <div className="w-full bg-slate-900 border border-slate-800 rounded-xl px-4 py-2.5 mb-2.5 flex items-center justify-around text-xs font-bold text-slate-200 shadow-sm">
              <span className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-sm bg-[#16a34a] inline-block shadow-xs" />
                <span>Online</span>
              </span>
              <span className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-sm bg-[#d97706] inline-block shadow-xs" />
                <span>Counter</span>
              </span>
              <span className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-sm bg-[#ef4444] inline-block shadow-xs" />
                <span>Not Available</span>
              </span>
            </div>
            
            <div className="rounded-2xl overflow-hidden shadow-md border border-slate-700/80 bg-[#0f172a]">
              <svg
                viewBox="0 0 1000 900"
                className="w-full h-auto select-none block"
                xmlns="http://www.w3.org/2000/svg"
              >
              {/* Definitions for gradients */}
              <defs>
                <linearGradient id="stageGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#8b5cf6" stopOpacity="1" />
                  <stop offset="50%" stopColor="#ec4899" stopOpacity="1" />
                  <stop offset="100%" stopColor="#f97316" stopOpacity="1" />
                </linearGradient>
                <linearGradient id="stageBorderGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#a855f7" stopOpacity="1" />
                  <stop offset="50%" stopColor="#f472b6" stopOpacity="1" />
                  <stop offset="100%" stopColor="#fb923c" stopOpacity="1" />
                </linearGradient>
              </defs>

              {/* Background */}
              <rect width="1000" height="900" fill="#0f172a" rx="20" />

              {/* STAGE (Center Top) */}
              <g>
                <rect
                  x="370"
                  y="40"
                  width="260"
                  height="360"
                  fill="url(#stageGradient)"
                  stroke="url(#stageBorderGradient)"
                  strokeWidth="4"
                  rx="14"
                />
                <MovingSpotlights idPrefix="seats" />
                <text
                  x="500"
                  y="185"
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize="28"
                  fontWeight="bold"
                  letterSpacing="2"
                  style={{ textShadow: "0 2px 10px rgba(0,0,0,0.85)" }}
                >
                  STAGE
                </text>
                <text
                  x="500"
                  y="220"
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize="14"
                  letterSpacing="4"
                  style={{ textShadow: "0 2px 8px rgba(0,0,0,0.85)" }}
                >
                  FRONT
                </text>
              </g>

              {/* BLOCK C2 (Top Left) */}
              <g onClick={() => handleBlockSelect('C2')} className={blockClass('C2')}>
                <rect
                  x="40"
                  y="40"
                  width="310"
                  height="190"
                  fill={blockFill('C2')}
                  stroke={activeStroke('C2')}
                  strokeWidth={activeWidth('C2')}
                  rx="12"
                />
                {renderBlockLabels('C2')}
              </g>

              {/* BLOCK A2 (Top Right) */}
              <g onClick={() => handleBlockSelect('A2')} className={blockClass('A2')}>
                <rect
                  x="650"
                  y="40"
                  width="310"
                  height="190"
                  fill={blockFill('A2')}
                  stroke={activeStroke('A2')}
                  strokeWidth={activeWidth('A2')}
                  rx="12"
                />
                {renderBlockLabels('A2')}
              </g>

              {/* BLOCK C3 (Outer Left) */}
              <g onClick={() => handleBlockSelect('C3')} className={blockClass('C3')}>
                <path
                  d={roundedPolygon("40,250 170,250 170,680 40,840", 12)}
                  fill={blockFill('C3')}
                  stroke={activeStroke('C3')}
                  strokeWidth={activeWidth('C3')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('C3')}
              </g>

              {/* BLOCK C1 (Inner Left) */}
              <g onClick={() => handleBlockSelect('C1')} className={blockClass('C1')}>
                <path
                  d={roundedPolygon("190,250 350,250 350,420 190,660", 12)}
                  fill={blockFill('C1')}
                  stroke={activeStroke('C1')}
                  strokeWidth={activeWidth('C1')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('C1')}
              </g>

              {/* BLOCK A1 (Inner Right) */}
              <g onClick={() => handleBlockSelect('A1')} className={blockClass('A1')}>
                <path
                  d={roundedPolygon("650,250 810,250 810,660 650,420", 12)}
                  fill={blockFill('A1')}
                  stroke={activeStroke('A1')}
                  strokeWidth={activeWidth('A1')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('A1')}
              </g>

              {/* BLOCK A3 (Outer Right) */}
              <g onClick={() => handleBlockSelect('A3')} className={blockClass('A3')}>
                <path
                  d={roundedPolygon("830,250 960,250 960,840 830,680", 12)}
                  fill={blockFill('A3')}
                  stroke={activeStroke('A3')}
                  strokeWidth={activeWidth('A3')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('A3')}
              </g>

              {/* BLOCK B1 (Main Center Front Trapezoid) */}
              <g onClick={() => handleBlockSelect('B1')} className={blockClass('B1')}>
                <path
                  d={roundedPolygon("370,420 630,420 780,660 220,660", 12)}
                  fill={blockFill('B1')}
                  stroke={activeStroke('B1')}
                  strokeWidth={activeWidth('B1')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('B1')}
              </g>

              {/* BLOCK B2 (Bottom Left) */}
              <g onClick={() => handleBlockSelect('B2')} className={blockClass('B2')}>
                <path
                  d={roundedPolygon("200,680 480,680 480,860 60,860", 12)}
                  fill={blockFill('B2')}
                  stroke={activeStroke('B2')}
                  strokeWidth={activeWidth('B2')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('B2')}
              </g>

              {/* BLOCK B3 (Bottom Right) */}
              <g onClick={() => handleBlockSelect('B3')} className={blockClass('B3')}>
                <path
                  d={roundedPolygon("520,680 800,680 940,860 520,860", 12)}
                  fill={blockFill('B3')}
                  stroke={activeStroke('B3')}
                  strokeWidth={activeWidth('B3')}
                  strokeLinejoin="round"
                />
                {renderBlockLabels('B3')}
              </g>
            </svg>
            </div>
          </div>
          {/* Stage Area - Top Center */}
          <div className="flex flex-col items-center">
            {showBlockSelector && !loading && eventReady && (
              <div className="w-[95%] max-w-lg bg-white rounded-2xl border border-slate-200 shadow-md overflow-hidden mb-4">
                <div className="bg-[#12193b] text-white px-4 py-2.5 flex items-center justify-between border-b border-slate-800">
                  <div className="flex items-center gap-2">
                    <i className="fa-solid fa-shapes text-sky-400 text-xs" />
                    <span className="text-xs font-black uppercase tracking-wider">Select Block</span>
                  </div>
                  {activeBlock && (
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`font-black text-[10px] px-2 py-0.5 rounded-md uppercase ${
                          isActiveBlockCounter
                            ? "bg-amber-400 text-slate-950"
                            : "bg-emerald-400 text-slate-950"
                        }`}
                      >
                        {isActiveBlockCounter ? "Counter • View Only" : "Online"}
                      </span>
                      <span className="bg-sky-500 text-slate-950 font-black text-xs px-2.5 py-0.5 rounded-md uppercase">
                        Block {activeBlock}
                      </span>
                    </div>
                  )}
                </div>
                <div className="px-4 py-3 flex flex-col items-center">
                <div className="text-center mb-3">
                  <p className="text-xs text-slate-600 font-medium">
                    {activeBlock
                      ? isActiveBlockCounter
                        ? `Block ${activeBlock} is counter selling only (view-only). Choose a green Online block to book.`
                        : `You selected Block ${activeBlock}. Available blocks in this section are shown below.`
                      : 'Select a block from the map above or choose directly:'}
                  </p>
                </div>
                <div className="relative w-full flex items-center justify-center leading-none flex-wrap gap-2">
                  {(() => {
                    const availableBlocks = getAvailableBlocks();
                    const renderBlockPill = (letter, activeBg) => {
                      const online = isOnlineBlock(letter);
                      return (
                        <button
                          key={letter}
                          onClick={() => {
                            if (activeBlock !== letter && selected.length > 0) {
                              selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
                            }
                            setActiveBlock(letter);
                            setBlockTapped(true);
                            setSelected([]);
                            setClickedFromMap(false);
                          }}
                          aria-label={`Select block ${letter}`}
                          title={online ? `Block ${letter} (Online Booking)` : `Block ${letter} (Counter Only • View Only)`}
                          className={`relative w-10 h-10 sm:w-12 sm:h-12 rounded-full flex items-center justify-center text-lg sm:text-xl font-black font-brand uppercase drop-shadow transition-all active:scale-95 ${
                            activeBlock === letter
                              ? `${online ? activeBg : "bg-amber-400 border-amber-200"} text-slate-900 scale-110 shadow-lg border-2`
                              : online
                              ? "bg-emerald-50 text-emerald-800 border border-emerald-300 hover:bg-emerald-100"
                              : "bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100"
                          }`}
                        >
                          {letter}
                        </button>
                      );
                    };
                    return (
                      <>
                        {/* Right Side Blocks */}
                        {availableBlocks.rightSide.length > 0 && (
                          <div className="flex items-center gap-1">
                            {availableBlocks.rightSide.map((letter) =>
                              renderBlockPill(letter, "bg-rose-400 border-rose-200")
                            )}
                          </div>
                        )}

                        {/* Front Center Blocks */}
                        {availableBlocks.frontCenter.length > 0 && (
                          <div className="flex items-center gap-1">
                            {availableBlocks.frontCenter.map((letter) =>
                              renderBlockPill(letter, "bg-amber-400 border-amber-200")
                            )}
                          </div>
                        )}

                        {/* Left Side Blocks */}
                        {availableBlocks.leftSide.length > 0 && (
                          <div className="flex items-center gap-1">
                            {availableBlocks.leftSide.map((letter) =>
                              renderBlockPill(letter, "bg-emerald-400 border-emerald-200")
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
                <div className="flex gap-0.5.5 mt-2 w-full">
                  <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-2 text-center flex-1 min-w-0">
                    <span className="text-sm font-black text-slate-900 block">{getBlockStats(activeBlock).total}</span>
                    <span className="text-[8px] font-bold text-slate-500 uppercase">Total Seat</span>
                  </div>
                  <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-2 text-center flex-1 min-w-0">
                    <span className="text-sm font-black text-emerald-600 block">{getBlockStats(activeBlock).available}</span>
                    <span className="text-[8px] font-bold text-emerald-500 uppercase">Available</span>
                  </div>
                  <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-2 text-center flex-1 min-w-0">
                    <span className="text-sm font-black text-red-500 block">{getBlockStats(activeBlock).total - getBlockStats(activeBlock).available}</span>
                    <span className="text-[8px] font-bold text-red-400 uppercase">Booked</span>
                  </div>
                </div>
                </div>
              </div>
            )}
          </div>

          {/* UserSeatGrid: Reactive real-time seat availability map */}
          <div ref={seatGridRef} id="seat-grid-container" className="scroll-mt-6 pt-1 -mx-2 sm:mx-0">
            <UserSeatGrid
              showId={eventId}
              eventId={eventId}
              activeBlock={activeBlock}
              selected={selected}
              onToggleSeat={toggleSeat}
              disabled={isActiveBlockCounter}
              isCounterOnly={isActiveBlockCounter}
              seatsByBlock={seatsByBlock}
              loading={loading}
              seatPrice={seatPrice}
            />
          </div>

          <p className="text-center text-[11px] text-slate-400 font-medium">
            {isActiveBlockCounter ? (
              <>
                Block <span className="font-black text-amber-600">{activeBlock}</span> is counter selling only (view-only). Select a green Online block to book.
              </>
            ) : (
              <>
                Tap a seat to select. Block: <span className="font-black text-amber-600">{activeBlock || "-"}</span> • Selected: <span className="font-black text-amber-600">{selected.length}</span>
              </>
            )}
          </p>
          </>
          )}
        </div>

        {/* Bottom Summary + CTA - only after an online seat is selected */}
        {!showEventList && activeBlock && !isActiveBlockCounter && selected.length > 0 && (
        <div className="fixed bottom-0 left-0 right-0 mx-auto max-w-2xl p-4 bg-white border-t border-slate-200/80 shadow-[0_-4px_20px_rgba(0,0,0,0.06)] space-y-2.5">
          {/* Calculation Bar */}
          <div className="flex items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
            <div className="flex items-center gap-2 text-xs min-w-0 flex-1">
              <span className="flex-shrink-0 bg-indigo-950 text-white font-black text-[10px] px-2 py-1 rounded-md">
                Block {activeBlock}
              </span>
              <div className="flex flex-wrap gap-1 min-w-0">
                {selected.length > 0 ? selected.map((s) => {
                  const fs = findFsSeat(activeBlock, s);
                  const displayLabel = fs
                    ? fs.seatLabel || `${fs.rowId}-${fs.seatNumber}`
                    : s;
                  return (
                    <span key={s} className="bg-amber-100 text-amber-800 text-[10px] font-bold px-1.5 py-0.5 rounded border border-amber-200">
                      {displayLabel}
                    </span>
                  );
                }) : <span className="text-slate-400 text-[10px]">No seat selected</span>}
              </div>
            </div>
            <div className="text-right flex-shrink-0">
              <p className="text-[8px] uppercase font-bold text-slate-400 tracking-wider">Total Amount</p>
              <p className="text-base font-black text-emerald-600 leading-tight">₹{selectedTotal}</p>
              <p className="text-[8px] text-slate-400 font-medium">Extra charges shown on next step</p>
            </div>
          </div>

          <button
            onClick={() => {
              // Always pass canonical seat ids: row-seatNumber (e.g. A-9, A-10)
              const displaySeats = selected.map((key) => {
                const fs = findFsSeat(activeBlock, key);
                if (fs) {
                  return fs.id || `${fs.rowId}-${fs.seatNumber}`;
                }
                if (key.includes("-")) return key;
                const m = String(key).match(/^([A-Za-z]+)(\d+)$/);
                if (m) return `${m[1].toUpperCase()}-${m[2]}`;
                return key;
              });
              const eventDate = currentEventData?.date || "";
              const eventTime = currentEventData?.time || "";
              const targetUrl = `/book?event=${encodeURIComponent(eventName)}&eventId=${eventId}&date=${encodeURIComponent(eventDate)}&time=${encodeURIComponent(eventTime)}&block=${activeBlock}&seats=${displaySeats.join(',')}&seatPrice=${seatPrice}`;
              const profile = getSavedCustomerProfile();
              if (!profile || !profile.full_name) {
                setShowLoginModal(true);
                return;
              } else {
                router.push(targetUrl);
              }
            }}
            disabled={selected.length === 0}
            className="w-full bg-gradient-to-r from-purple-700 to-indigo-800 text-white font-extrabold text-sm py-3.5 rounded-2xl shadow-md flex items-center justify-center gap-2 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <i className="fa-solid fa-ticket -rotate-12 text-base" />
            <span>Continue with {selected.length > 0 ? `${selected.length} seat${selected.length > 1 ? "s" : ""} • ₹${selectedTotal}` : "seat selection"}</span>
            <i className="fa-solid fa-chevron-right text-xs ml-1" />
          </button>
        </div>
        )}

        {/* Counter Notice Toast */}
        {/* Login Required Modal */}
        <LoginRequiredModal
          isOpen={showLoginModal}
          onClose={() => setShowLoginModal(false)}
          title="Please Register or Log In First"
          message="You can freely explore all seat rows, stage layout, and event details. Please register or log in first, then you can book seat tickets."
          actionText="Register / Log In to Book"
        />

        {counterNotice && (
          <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 max-w-md w-[92%] bg-amber-500 text-slate-950 font-black text-xs px-4 py-3 rounded-2xl shadow-2xl flex items-center justify-between gap-3 border border-amber-400 animate-in fade-in slide-in-from-bottom-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <i className="fa-solid fa-store text-base text-amber-950 flex-shrink-0" />
              <span className="truncate">{counterNotice}</span>
            </div>
            <button
              onClick={() => setCounterNotice("")}
              className="w-5 h-5 rounded-full bg-amber-600/30 hover:bg-amber-600/50 flex items-center justify-center text-slate-950 flex-shrink-0"
            >
              <i className="fa-solid fa-xmark text-[11px]" />
            </button>
          </div>
        )}

        {seatCollisionNotice && (
          <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 max-w-md w-[92%] bg-rose-600 text-white font-black text-xs px-4 py-3 rounded-2xl shadow-2xl flex items-center justify-between gap-3 border border-rose-500 animate-in fade-in slide-in-from-bottom-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <i className="fa-solid fa-circle-exclamation text-base text-rose-200 flex-shrink-0" />
              <span className="truncate">{seatCollisionNotice}</span>
            </div>
            <button
              onClick={() => setSeatCollisionNotice("")}
              className="w-5 h-5 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center text-white flex-shrink-0"
            >
              <i className="fa-solid fa-xmark text-[11px]" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export { default as UserSeatGrid } from "../components/UserSeatGrid";

export default function SeatSelectionPage() {
  return (
    <Suspense fallback={null}>
      <SeatSelectionContent />
    </Suspense>
  );
}
