"use client";

import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Header from "../components/Header";
import BottomNav from "../components/BottomNav";
import BlockCategoryDiagram from "../components/BlockCategoryDiagram";
import UserSeatGrid from "../components/UserSeatGrid";
import {
  subscribeSeats,
  holdSeat,
  releaseSeatHold,
  getHoldSessionId,
} from "../../lib/seats";
import {
  subscribeBlockCategories,
  isBlockOnline,
  blockDisplayName,
} from "../../lib/blockCategories";
import { getPriceForRow, subscribeTicketTypes } from "../../lib/ticketTypes";
import { fetchEvents } from "../../lib/events";
import { getSavedCustomerProfile } from "../../lib/supabase";
import LoginRequiredModal from "../components/LoginRequiredModal";

function SelectSeatsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const eventId = searchParams.get("eventId") || "";
  const eventName = searchParams.get("event") || "Event";
  const eventDate = searchParams.get("date") || "";
  const eventTime = searchParams.get("time") || "";
  const returnTo = searchParams.get("return") || "";

  const [activeBlock, setActiveBlock] = useState(null);
  const [selected, setSelected] = useState([]);
  const [selectedLabels, setSelectedLabels] = useState({});
  const [seatsByBlock, setSeatsByBlock] = useState({});
  const [loading, setLoading] = useState(true);
  const [blockCats, setBlockCats] = useState([]);
  const [ticketTypes, setTicketTypes] = useState([]);
  const [eventBanner, setEventBanner] = useState("");
  const [counterNotice, setCounterNotice] = useState("");
  const [seatCollisionNotice, setSeatCollisionNotice] = useState("");
  const [showLoginModal, setShowLoginModal] = useState(false);

  const seatGridRef = useRef(null);

  useEffect(() => subscribeBlockCategories((cats) => setBlockCats(cats), eventId), [eventId]);
  useEffect(() => subscribeTicketTypes(setTicketTypes, eventId), [eventId]);

  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;
    fetchEvents()
      .then((list) => {
        if (cancelled) return;
        const matched = list.find((e) => e.key === eventId || e.id === eventId);
        if (matched?.banner) setEventBanner(matched.banner);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [eventId]);

  const isOnlineBlock = (id) => isBlockOnline(blockCats, id);
  const blockLabel = (id) => blockDisplayName(blockCats, id);
  const isActiveBlockCounter = Boolean(
    activeBlock && blockCats.length > 0 && !isOnlineBlock(activeBlock)
  );

  // If activeBlock gets turned into counter-only in Supabase, clear online holds while keeping rows visible read-only
  useEffect(() => {
    if (activeBlock && blockCats.length > 0 && !isOnlineBlock(activeBlock)) {
      if (selected.length > 0) {
        selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
        setSelected([]);
        setSelectedLabels({});
        setCounterNotice("This block is available for counter booking only. Seat rows are view-only.");
        setTimeout(() => setCounterNotice(""), 5000);
      }
    }
  }, [activeBlock, blockCats, eventId]);

  const getSeatRealPrice = useCallback(
    (key) => {
      if (!activeBlock || !isOnlineBlock(activeBlock)) {
        setCounterNotice("Counter selling block — seats are view-only. Select a green Online block to book.");
        setTimeout(() => setCounterNotice(""), 4500);
        return;
      }
      const list = seatsByBlock[activeBlock] || [];
      const fs = list.find(
        (s) =>
          s.id === key ||
          s.seatLabel === key ||
          `${s.rowId}-${s.seatNumber}` === key ||
          `${s.rowId}${s.seatNumber}` === key
      );
      if (fs?.price != null && Number(fs.price) > 50) return Number(fs.price);
      const rowId =
        fs?.rowId ||
        String(key).split("-")[1] ||
        String(key).replace(/\d+$/, "");
      return getPriceForRow(rowId, ticketTypes);
    },
    [activeBlock, seatsByBlock, ticketTypes]
  );

  const selectedTotal = useMemo(() => {
    if (!selected.length) return 0;
    return selected.reduce((sum, k) => sum + getSeatRealPrice(k), 0);
  }, [selected, getSeatRealPrice]);

  const seatPrice = useMemo(() => {
    if (selected.length > 0) {
      return Math.round(selectedTotal / selected.length);
    }
    const list = seatsByBlock[activeBlock] || [];
    const found = list.find((s) => s.price != null && Number(s.price) > 50);
    return found ? Number(found.price) : getPriceForRow("A");
  }, [selected, selectedTotal, seatsByBlock, activeBlock]);

  useEffect(() => {
    if (!eventId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    let first = true;
    const unsub = subscribeSeats(eventId, (seats) => {
      setSeatsByBlock(seats);
      if (first) {
        first = false;
        setLoading(false);
      }
    });
    return () => unsub();
  }, [eventId]);

  const toggleSeat = useCallback(
    (key, seatObj, isCollision = false) => {
      if (isCollision) {
        setSelected((prev) => prev.filter((k) => k !== key));
        setSelectedLabels((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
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
        setCounterNotice("Counter selling block — seats are view-only. Select a green Online block to book.");
        setTimeout(() => setCounterNotice(""), 4500);
        return;
      }
      const list = seatsByBlock[activeBlock] || [];
      const fs = list.find(
        (s) =>
          s.id === key ||
          s.seatLabel === key ||
          `${s.rowId}-${s.seatNumber}` === key ||
          `${s.rowId}${s.seatNumber}` === key
      );
      const st = String(fs?.status || "").toLowerCase();
      const sid = getHoldSessionId();
      if (
        fs &&
        (st === "booked" ||
          st === "locked" ||
          st === "sold" ||
          (st === "reserved" && fs.reservedBy && fs.reservedBy !== sid))
      ) {
        setSeatCollisionNotice(
          "This seat has just been reserved by another customer. Please select another seat."
        );
        setTimeout(() => setSeatCollisionNotice(""), 5000);
        return;
      }

      const removing = selected.includes(key);
      if (!removing && selected.length >= 10) return;

      const label =
        fs?.seatLabel ||
        (fs?.rowId && fs?.seatNumber ? `${fs.rowId}${fs.seatNumber}` : key);

      if (removing) {
        setSelected((prev) => prev.filter((k) => k !== key));
        setSelectedLabels((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        releaseSeatHold(eventId, activeBlock, key);
      } else {
        setSelected((prev) => (prev.includes(key) ? prev : [...prev, key]));
        setSelectedLabels((prev) => ({ ...prev, [key]: label }));
        holdSeat(eventId, activeBlock, key).then((res) => {
          if (res && res.success === false) {
            setSelected((prev) => prev.filter((k) => k !== key));
            setSelectedLabels((prev) => {
              const next = { ...prev };
              delete next[key];
              return next;
            });
            setSeatCollisionNotice(
              res.message ||
                "This seat has just been reserved by another customer. Please select another seat."
            );
            setTimeout(() => setSeatCollisionNotice(""), 5000);
          }
        });
      }
    },
    [activeBlock, selected, eventId, seatsByBlock]
  );

  const handleBlockSelect = (blockId) => {
    if (activeBlock !== blockId && selected.length > 0) {
      selected.forEach((k) => releaseSeatHold(eventId, activeBlock, k));
      setSelected([]);
      setSelectedLabels({});
    }
    if (!isOnlineBlock(blockId)) {
      setCounterNotice("Counter selling block — seat rows are view-only. Select a green Online block to book.");
      setTimeout(() => setCounterNotice(""), 4500);
    }
    setActiveBlock(blockId);
    setTimeout(() => {
      seatGridRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  };

  const totalAmount = selectedTotal;

  const handleProceed = () => {
    const profile = getSavedCustomerProfile();
    if (!profile || !profile.full_name) {
      setShowLoginModal(true);
      return;
    }
    if (!activeBlock || selected.length === 0) return;
    if (!isOnlineBlock(activeBlock)) {
      setCounterNotice("This block is available for counter booking only. Please select another block.");
      return;
    }
    const params = new URLSearchParams();
    if (eventId) params.set("eventId", eventId);
    if (eventName) params.set("event", eventName);
    if (eventDate) params.set("date", eventDate);
    if (eventTime) params.set("time", eventTime);
    params.set("block", activeBlock);
    params.set("seats", selected.join(","));
    params.set("seatPrice", String(seatPrice));
    const dest = returnTo
      ? `${returnTo}${returnTo.includes("?") ? "&" : "?"}${params.toString()}`
      : `/book?${params.toString()}`;
    router.push(dest);
  };

  if (!eventId) {
    return (
      <div className="bg-slate-900 min-h-screen">
        <div className="bg-[#f8faff] min-h-screen">
          <Header />
          <div className="p-6 text-center">
            <p className="text-sm font-bold text-slate-600">
              No event selected. Please choose an event first.
            </p>
            <button
              onClick={() => router.push("/")}
              className="mt-4 bg-indigo-600 text-white font-bold text-sm px-5 py-2.5 rounded-xl"
            >
              Go Home
            </button>
          </div>
          <BottomNav active="home" />
        </div>
      </div>
    );
  }

  return (
    <div className="bg-slate-900 min-h-screen text-slate-800 antialiased selection:bg-rose-500 selection:text-white">
      <div className="bg-[#f8faff] min-h-screen relative pb-32 shadow-2xl flex flex-col overflow-x-hidden">
        <Header />

        <div className="flex-1 p-4 space-y-4">
          {/* Title */}
          <div className="text-center">
            <h2 className="text-lg font-black text-slate-900 font-brand">
              Select Your Seat
            </h2>
            <p className="text-[11px] text-slate-500 font-medium">
              {eventName}
              {eventDate ? ` • ${eventDate}` : ""}
            </p>
          </div>

          {/* Event banner — until the shopper picks a block */}
          {!activeBlock && eventBanner && (
            <div className="w-full rounded-2xl overflow-hidden border border-slate-200 shadow-sm bg-slate-100">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={eventBanner}
                alt={eventName}
                className="w-full h-auto object-contain max-h-64"
                decoding="async"
                onError={(e) => {
                  e.currentTarget.parentElement.style.display = "none";
                }}
              />
            </div>
          )}

          {/* Stage Diagram Only */}
          <BlockCategoryDiagram
            seatsByBlock={seatsByBlock}
            activeBlock={activeBlock}
            onSelectBlock={handleBlockSelect}
            allowCounterView={true}
            seatPrice={seatPrice}
            eventId={eventId}
            title="Stage & Block Map"
          />

          {/* Seat Rows — only real seats from database */}
          {activeBlock && (
            <div ref={seatGridRef} className="space-y-3 -mx-1.5 sm:mx-0">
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
          )}

          {!activeBlock && !loading && (
            <p className="text-center text-xs text-slate-400 font-medium py-4">
              Tap any block on the map to view seats (green blocks can be booked online)
            </p>
          )}
        </div>

        {/* Bottom Bar: selected seats + total + Proceed */}
        {activeBlock && !isActiveBlockCounter && selected.length > 0 && (
          <div className="fixed bottom-0 left-0 right-0 mx-auto max-w-2xl p-4 bg-white border-t border-slate-200/80 shadow-[0_-4px_20px_rgba(0,0,0,0.08)] space-y-2.5 z-40">
            {/* Selected seat chips — show seat labels like A1, B2 */}
            <div className="flex flex-wrap gap-1.5">
              {selected.map((s) => (
                <span
                  key={s}
                  className="bg-amber-100 text-amber-900 border border-amber-300 text-[11px] font-black px-2 py-0.5 rounded-lg flex items-center gap-1.5"
                >
                  <span>{selectedLabels[s] || s}</span>
                  <button
                    type="button"
                    onClick={() => toggleSeat(s)}
                    className="text-amber-700 hover:text-rose-600"
                  >
                    <i className="fa-solid fa-xmark text-[9px]" />
                  </button>
                </span>
              ))}
            </div>

            {/* Total row */}
            <div className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
              <div>
                <div className="text-[11px] text-slate-700 font-bold">
                  {selected.length} seat{selected.length > 1 ? "s" : ""}
                  {seatPrice > 0 ? ` × ₹${seatPrice}` : ""}
                </div>
                <div className="text-[9px] text-slate-400 font-medium">
                  Extra charges shown in Payment Breakdown
                </div>
              </div>
              <div className="text-right">
                <span className="text-[9px] uppercase font-bold text-slate-400 block tracking-wider">
                  Total Amount
                </span>
                <span className="text-base font-black text-slate-900 font-brand">
                  ₹{totalAmount}
                </span>
              </div>
            </div>

            {/* Proceed */}
            <button
              type="button"
              onClick={handleProceed}
              className="w-full bg-gradient-to-r from-indigo-600 to-purple-600 text-white font-extrabold text-sm py-3.5 rounded-2xl shadow-lg shadow-indigo-200 active:scale-[0.97] transition-all flex items-center justify-center gap-2"
            >
              <span>
                Proceed • ₹{totalAmount}
              </span>
              <i className="fa-solid fa-arrow-right" />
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

export default function SelectSeatsPage() {
  return (
    <Suspense fallback={null}>
      <SelectSeatsContent />
    </Suspense>
  );
}
