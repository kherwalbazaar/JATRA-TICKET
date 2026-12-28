"use client";

import React, { useEffect, useMemo, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  subscribeSeats,
  holdSeat,
  releaseSeatHold,
  reserveSeatsTransaction,
  BLOCK_GROUPS,
  getHoldSessionId,
  isHoldFresh,
  holdSessionId,
} from "../../lib/seats";
import {
  createReservation,
  cancelReservation,
  fetchReservationStatus,
  readActiveReservation,
  saveActiveReservation,
  PAYMENT_EXPIRED_MESSAGE,
} from "../../lib/reservation";
import { calculateCustomerCharges } from "../../lib/pricing";
import {
  getSavedCustomerProfile,
  getActiveCustomerProfile,
  recordCustomerVisit,
} from "../../lib/supabase";
import {
  subscribeBlockCategories,
  blockDisplayName,
  isBlockOnline,
} from "../../lib/blockCategories";
import { fetchEvents, getEventExpiryInfo } from "../../lib/events";
import { subscribeTicketTypes, getPriceForRow } from "../../lib/ticketTypes";
import UserSeatGrid from "./UserSeatGrid";
import BlockCategoryDiagram from "./BlockCategoryDiagram";
import LoginRequiredModal from "./LoginRequiredModal";
import FakePaymentModal from "./FakePaymentModal";
import PaymentQrModal from "./PaymentQrModal";

export const bookingTiers = [
  { id: "standing", name: "STANDING", price: 50, gate: "Gate A" },
  { id: "special", name: "SPECIAL", price: 100, gate: "Gate B" },
  { id: "vip", name: "VIP", price: 200, gate: "Gate C" },
  { id: "star", name: "STAR", price: 500, gate: "Gate D" },
];

export default function BookingForm({
  onClose,
  fullPage = false,
  initialEventId = "",
  initialEventName = "",
  initialDate = "",
  initialTime = "",
  block: initialBlock = "",
  seats: initialSeats = "",
  seatPrice: initialSeatPrice = 0,
  initialTierId = "vip",
  initialQuantity = 1,
  eventName: propEventName = "",
}) {
  const router = useRouter();

  // Resolved Event States
  const [resolvedEventId, setResolvedEventId] = useState(initialEventId || "");
  const [resolvedEventName, setResolvedEventName] = useState(
    initialEventName || propEventName || "Event"
  );
  const [eventDate, setEventDate] = useState(initialDate || "");
  const [eventTime, setEventTime] = useState(initialTime || "");

  // Seat & Block Selection States
  const [activeBlock, setActiveBlock] = useState(initialBlock || null);
  const [selectedSeats, setSelectedSeats] = useState(
    initialSeats ? initialSeats.split(",").filter(Boolean) : []
  );
  const [seatsByBlock, setSeatsByBlock] = useState({});
  const [loadingSeats, setLoadingSeats] = useState(true);
  const [blockCats, setBlockCats] = useState([]);

  // Profile States
  const [profile, setProfile] = useState(null);
  const [profileLoading, setProfileLoading] = useState(true);

  // Sequential Step States (1: Seat Selection, 2: Ticket Details, 3: Payment Breakdown, 4: Confirm & Book)
  const [activeStep, setActiveStep] = useState(
    initialSeats && initialSeats.split(",").filter(Boolean).length > 0 ? 2 : 1
  );

  // Payment & Submission States
  const [paymentMethod, setPaymentMethod] = useState("direct");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [bookingConfirmed, setBookingConfirmed] = useState(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [showFakePayModal, setShowFakePayModal] = useState(false);
  const [fakePayState, setFakePayState] = useState("");

  // Payment reservation (60s server-validated hold), QR popup and cancel guard
  const [reservation, setReservation] = useState(null);
  const [reservationWindowMs, setReservationWindowMs] = useState(60000);
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrNotice, setQrNotice] = useState("");
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);

  // 1. Subscribe to Live Block Categories
  useEffect(() => subscribeBlockCategories((cats) => setBlockCats(cats), resolvedEventId), [resolvedEventId]);

  // 1.b Subscribe to Live Ticket Types
  const [ticketTypes, setTicketTypes] = useState([]);
  useEffect(() => {
    if (!resolvedEventId) return;
    const unsub = subscribeTicketTypes(setTicketTypes, resolvedEventId);
    return () => {
      if (typeof unsub === "function") unsub();
    };
  }, [resolvedEventId]);

  const isOnline = (id) => isBlockOnline(blockCats, id);
  const getBlockName = (id) => blockDisplayName(blockCats, id);
  const isActiveBlockCounter = Boolean(
    activeBlock && blockCats.length > 0 && !isOnline(activeBlock)
  );

  // 2. Resolve Event Details if not passed
  useEffect(() => {
    let cancelled = false;
    async function loadEvent() {
      if (resolvedEventId) return;
      try {
        const events = await fetchEvents();
        if (cancelled || !events || !events.length) return;
        const matched = events[0];
        setResolvedEventId(matched.key || matched.id || "");
        setResolvedEventName(matched.eventTitle || matched.name || "Event");
        setEventDate(matched.date || "");
        setEventTime(matched.time || "11:00 PM");
      } catch (e) {
        console.warn("fetchEvents notice:", e);
      }
    }
    loadEvent();
    return () => {
      cancelled = true;
    };
  }, [resolvedEventId]);

  // 3. Profile Validation & Auto-load on Mount
  useEffect(() => {
    let cancelled = false;
    async function verifyProfile() {
      setProfileLoading(true);
      const saved = getSavedCustomerProfile();
      if (saved && saved.full_name) {
        if (!cancelled) {
          setProfile(saved);
          setProfileLoading(false);
        }
        if (saved.mobile) {
          try {
            window.localStorage.setItem("jatra:customer_mobile", String(saved.mobile).replace(/\D/g, "").slice(-10));
          } catch (e) {}
        }
        recordCustomerVisit();
        return;
      }

      const active = await getActiveCustomerProfile();
      if (!cancelled) {
        if (active && active.full_name) {
          setProfile(active);
          setProfileLoading(false);
          if (active.mobile) {
            try {
              window.localStorage.setItem("jatra:customer_mobile", String(active.mobile).replace(/\D/g, "").slice(-10));
            } catch (e) {}
          }
          recordCustomerVisit();
        } else {
          setProfileLoading(false);
        }
      }
    }
    verifyProfile();
    return () => {
      cancelled = true;
    };
  }, [router]);

  // 4. Live Seats Subscription
  useEffect(() => {
    if (!resolvedEventId) return;
    setLoadingSeats(true);
    let firstSnapshot = true;
    const unsubscribe = subscribeSeats(resolvedEventId, (seats) => {
      setSeatsByBlock(seats);
      if (firstSnapshot) {
        firstSnapshot = false;
        setLoadingSeats(false);
      }
    });
    return () => unsubscribe();
  }, [resolvedEventId]);

  // 5. Auto-select first online block with seats
  useEffect(() => {
    if (!activeBlock && Object.keys(seatsByBlock).length > 0) {
      const onlineWithSeats = Object.keys(seatsByBlock).find(
        (b) => (seatsByBlock[b] || []).length > 0 && isOnline(b)
      );
      if (onlineWithSeats) {
        setActiveBlock(onlineWithSeats);
      } else {
        const first = Object.keys(seatsByBlock).find(
          (b) => (seatsByBlock[b] || []).length > 0
        );
        if (first) setActiveBlock(first);
      }
    }
  }, [seatsByBlock, activeBlock, blockCats]);

  // Available block groups
  const availableBlocks = useMemo(() => {
    const fsBlocks = Object.keys(seatsByBlock)
      .filter((b) => (seatsByBlock[b] || []).length > 0)
      .sort();

    const all = [
      ...new Set([
        ...BLOCK_GROUPS.rightSide,
        ...BLOCK_GROUPS.frontCenter,
        ...BLOCK_GROUPS.leftSide,
        ...fsBlocks,
      ]),
    ];

    return all.filter(isOnline);
  }, [seatsByBlock, blockCats]);

  // Detailed seat and pricing breakdown for currently selected seats
  const selectedSeatDetails = useMemo(() => {
    const list = seatsByBlock[activeBlock] || [];
    return selectedSeats.map((key) => {
      const fs = list.find(
        (s) =>
          s.id === key ||
          s.seatLabel === key ||
          `${s.rowId}-${s.seatNumber}` === key ||
          `${s.rowId}${s.seatNumber}` === key
      );

      const rowId = String(
        fs?.rowId ||
          fs?.row ||
          (key.includes("-") ? key.split("-")[1] : key.replace(/\d+$/, "")) ||
          "A"
      ).trim().toUpperCase();

      const seatNumber =
        fs?.seatNumber ||
        (key.includes("-") ? key.split("-")[2] : key.match(/\d+$/)?.[0]) ||
        "";
      const seatLabel =
        fs?.seatLabel || (rowId && seatNumber ? `${rowId}${seatNumber}` : key);

      // Determine price: Supabase seat price -> row ticket type -> getPriceForRow fallback
      let price = 0;
      if (fs && fs.price != null && Number(fs.price) > 0 && Number(fs.price) !== 50) {
        price = Number(fs.price);
      } else {
        price = getPriceForRow(rowId, ticketTypes);
      }

      // Determine tier name
      let tierName = "";
      if (Array.isArray(ticketTypes) && ticketTypes.length > 0) {
        const matched = ticketTypes.find(
          (tt) =>
            Array.isArray(tt.rows) &&
            tt.rows.map((r) => String(r).toUpperCase()).includes(rowId)
        );
        if (matched?.name) tierName = matched.name;
      }
      if (!tierName) {
        if (["A", "B", "C", "D", "E"].includes(rowId) || price === 200) tierName = "Star";
        else if (["F", "G", "H", "I", "J", "K"].includes(rowId) || price === 150) tierName = "VIP";
        else if (["L", "M", "N", "O", "P", "Q", "R"].includes(rowId) || price === 120) tierName = "Special";
        else if (price === 100) tierName = "3rd Class";
        else tierName = "Seated";
      }

      return {
        key,
        rowId,
        seatNumber,
        seatLabel,
        price,
        tierName,
      };
    });
  }, [selectedSeats, seatsByBlock, activeBlock, ticketTypes]);

  // Total quantity and ticket subtotal
  const quantity = selectedSeats.length;

  const ticketSubtotal = useMemo(() => {
    if (selectedSeatDetails.length > 0) {
      return selectedSeatDetails.reduce((sum, s) => sum + s.price, 0);
    }
    return 0;
  }, [selectedSeatDetails]);

  // Unit seat price
  const seatPrice = useMemo(() => {
    if (selectedSeatDetails.length > 0) {
      const prices = [...new Set(selectedSeatDetails.map((s) => s.price))];
      if (prices.length === 1) return prices[0];
      return Math.round(ticketSubtotal / selectedSeatDetails.length);
    }
    if (initialSeatPrice && Number(initialSeatPrice) > 50) {
      return Number(initialSeatPrice);
    }
    const list = seatsByBlock[activeBlock] || [];
    const found = list.find((s) => s.price != null && Number(s.price) > 50);
    if (found) return Number(found.price);
    return getPriceForRow("A", ticketTypes);
  }, [selectedSeatDetails, ticketSubtotal, initialSeatPrice, seatsByBlock, activeBlock, ticketTypes]);

  const displaySeatPrice = useMemo(() => {
    if (selectedSeatDetails.length > 0) {
      const prices = [...new Set(selectedSeatDetails.map((s) => s.price))].sort((a, b) => a - b);
      if (prices.length === 1) return `₹${prices[0]}`;
      return `₹${prices[0]} - ₹${prices[prices.length - 1]}`;
    }
    return `₹${seatPrice}`;
  }, [selectedSeatDetails, seatPrice]);

  const selectedTierName = useMemo(() => {
    if (selectedSeatDetails.length > 0) {
      const tiers = [...new Set(selectedSeatDetails.map((s) => s.tierName))];
      return tiers.join(" & ");
    }
    return "";
  }, [selectedSeatDetails]);

  const pricing = useMemo(
    () => calculateCustomerCharges(ticketSubtotal),
    [ticketSubtotal]
  );
  const totalAmountPayable = pricing.finalCustomerAmount;

  // Step Validation States
  const isStep1Completed = quantity > 0;
  const isStep2Completed =
    isStep1Completed && profile && Boolean(profile.full_name) && quantity > 0;
  const isStep3Completed = isStep2Completed && totalAmountPayable > 0;
  const isStep4Enabled = isStep3Completed && !isSubmitting;

  // The floating strip only books; it unlocks once every step above is done.
  const bookingReady = isStep3Completed && activeStep === 4;
  const pendingStep = !isStep1Completed
    ? "Select your seats"
    : !isStep2Completed
      ? "Verify your profile details"
      : !isStep3Completed
        ? "Review the payment breakdown"
        : "Choose a booking method";

  // Invalidate later steps if seats are removed
  useEffect(() => {
    if (quantity === 0 && activeStep > 1) {
      setActiveStep(1);
    }
  }, [quantity, activeStep]);

  // Seat toggle handler
  const toggleSeat = useCallback(
    (key, seatObj, isCollision = false) => {
      if (isCollision) {
        setSelectedSeats((prev) => prev.filter((k) => k !== key));
        setErrorMessage(
          "This seat has just been reserved by another customer. Please select another seat."
        );
        setTimeout(() => setErrorMessage(""), 5000);
        return;
      }
      const profile = getSavedCustomerProfile();
      if (!profile || !profile.full_name) {
        setShowLoginModal(true);
        return;
      }
      if (!activeBlock || !isOnline(activeBlock)) {
        setErrorMessage("Counter selling block — seats are view-only. Select a green Online block to book.");
        setTimeout(() => setErrorMessage(""), 4500);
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

      if (fs && (st === "booked" || st === "locked" || st === "sold")) {
        setErrorMessage(
          "This seat has just been reserved by another customer. Please select another seat."
        );
        setTimeout(() => setErrorMessage(""), 5000);
        return;
      }
      if (fs && st === "reserved" && fs.reservedBy && holdSessionId(fs.reservedBy) !== sid) {
        setErrorMessage(
          "This seat has just been reserved by another customer. Please select another seat."
        );
        setTimeout(() => setErrorMessage(""), 5000);
        return;
      }

      const removing = selectedSeats.includes(key);
      if (!removing && selectedSeats.length >= 10) return;

      if (removing) {
        setSelectedSeats((prev) => prev.filter((k) => k !== key));
        releaseSeatHold(resolvedEventId, activeBlock, key);
      } else {
        setSelectedSeats((prev) => (prev.includes(key) ? prev : [...prev, key]));
        holdSeat(resolvedEventId, activeBlock, key).then((res) => {
          if (res && res.success === false) {
            setSelectedSeats((prev) => prev.filter((k) => k !== key));
            setErrorMessage(
              res.message ||
                "This seat has just been reserved by another customer. Please select another seat."
            );
            setTimeout(() => setErrorMessage(""), 5000);
          }
        });
      }
    },
    [activeBlock, selectedSeats, resolvedEventId, seatsByBlock]
  );

  // Normalise the selected keys to the seat ids stored in Supabase
  const resolveDisplaySeats = useCallback(() => {
    return selectedSeats.map((key) => {
      if (!activeBlock || !isOnline(activeBlock)) {
        setErrorMessage("Counter selling block — seats are view-only. Select a green Online block to book.");
        setTimeout(() => setErrorMessage(""), 4500);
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
      if (fs) return fs.id || `${fs.rowId}-${fs.seatNumber}`;
      if (key.includes("-")) return key;
      const m = String(key).match(/^([A-Za-z]+)(\d+)$/);
      if (m) return `${m[1].toUpperCase()}-${m[2]}`;
      return key;
    });
  }, [selectedSeats, seatsByBlock, activeBlock]);

  const clearReservation = useCallback(() => {
    setReservation(null);
    setShowQrModal(false);
    setQrNotice("");
    saveActiveReservation(null);
  }, []);

  // Seats were just released by the server: drop the local selection too
  const handleReservationExpired = useCallback(() => {
    clearReservation();
    setSelectedSeats([]);
    setActiveStep(1);
    setErrorMessage(PAYMENT_EXPIRED_MESSAGE);
    setTimeout(() => setErrorMessage(""), 9000);
  }, [clearReservation]);

  const releaseAllHolds = useCallback(() => {
    const sid = getHoldSessionId();
    if (reservation?.reservationId) {
      cancelReservation({
        eventId: resolvedEventId,
        reservationId: reservation.reservationId,
        sessionId: sid,
      }).catch(() => {});
    } else {
      selectedSeats.forEach((k) => releaseSeatHold(resolvedEventId, activeBlock, k));
    }
  }, [reservation, resolvedEventId, selectedSeats, activeBlock]);

  // "Yes, Cancel Booking" — give the seats back and leave the checkout
  const cancelBooking = useCallback(
    (after) => {
      releaseAllHolds();
      clearReservation();
      setShowFakePayModal(false);
      setShowCancelConfirm(false);
      setSelectedSeats([]);
      setActiveStep(1);
      if (typeof after === "function") after();
    },
    [releaseAllHolds, clearReservation]
  );

  // Arm the payment hold, then open the matching payment surface
  const startPayment = useCallback(async () => {
    const seats = resolveDisplaySeats();
    if (!resolvedEventId || seats.length === 0) return;

    setIsSubmitting(true);
    try {
      const res = await createReservation({
        eventId: resolvedEventId,
        block: activeBlock,
        seats,
        sessionId: getHoldSessionId(),
      });

      if (!res.ok || !res.success) {
        setErrorMessage(
          res.error || "Could not hold your seats for payment. Please try again."
        );
        if (res.code === "SEAT_COLLISION" || res.code === "SEAT_ALREADY_RESERVED") {
          setSelectedSeats([]);
          setActiveStep(1);
        }
        return;
      }

      const info = {
        reservationId: res.reservationId,
        eventId: resolvedEventId,
        block: activeBlock,
        seats,
        expiresAt: res.expiresAt,
        seatPrice,
        eventName: resolvedEventName,
      };
      setReservation(info);
      setReservationWindowMs(Number(res.windowMs) || 60000);
      saveActiveReservation(info);
      setQrNotice("");

      if (!res.qrAvailable && res.testMode) {
        // No payable QR configured yet and PAYMENT_TEST_MODE is on: keep the
        // existing in-app UPI options reachable instead of a dead end.
        setShowFakePayModal(true);
        return;
      }
      setShowQrModal(true);
    } finally {
      setIsSubmitting(false);
    }
  }, [resolveDisplaySeats, resolvedEventId, activeBlock, seatPrice, resolvedEventName]);

  const handleSelectBlock = (b) => {
    if (b === activeBlock) return;
    // Release previous block holds if changing block
    if (selectedSeats.length > 0) {
      selectedSeats.forEach((k) =>
        releaseSeatHold(resolvedEventId, activeBlock, k)
      );
      setSelectedSeats([]);
    }
    setActiveBlock(b);
  };

  // Navigate to dedicated seat-selection page (diagram → block → seats → proceed)
  const goToSeatSelection = useCallback(() => {
    const params = new URLSearchParams();
    if (resolvedEventId) params.set("eventId", resolvedEventId);
    if (resolvedEventName) params.set("event", resolvedEventName);
    if (eventDate) params.set("date", eventDate);
    if (eventTime) params.set("time", eventTime);
    if (activeBlock) params.set("block", activeBlock);
    if (selectedSeats && selectedSeats.length > 0) {
      params.set("seats", selectedSeats.join(","));
    }
    if (seatPrice) params.set("seatPrice", String(seatPrice));
    const returnPath =
      typeof window !== "undefined"
        ? window.location.pathname + window.location.search
        : "/book";
    params.set("return", returnPath);
    router.push(`/select-seats?${params.toString()}`);
  }, [
    resolvedEventId,
    resolvedEventName,
    eventDate,
    eventTime,
    activeBlock,
    selectedSeats,
    seatPrice,
    router,
  ]);

  // Step 4 Confirm & Book Submission
  const handleConfirmAndBook = async () => {
    if (!profile || !profile.full_name) {
      setShowLoginModal(true);
      return;
    }
    if (!isStep4Enabled) return;
    if (isSubmitting) return;

    if (paymentMethod === "counter") {
      await handleExecuteBooking({ bookingMethod: "counter", method: "Cash" });
    } else {
      await startPayment();
    }
  };

  const handleExecuteBooking = async (details = {}) => {
    setIsSubmitting(true);
    setErrorMessage("");
    setFakePayState("Reserving seats and confirming ticket...");

    try {
      // Revalidate and normalize seat keys
      const displaySeats = resolveDisplaySeats();

      const blockLabel = getBlockName(activeBlock) || activeBlock;

      // Clean canonical booking & payment parameters
      const isCounter = (details.bookingMethod || paymentMethod) === "counter";
      const resolvedBookingMethod = isCounter ? "counter" : "direct";
      const resolvedPaymentMethod = isCounter ? "Cash" : (details.method || "UPI");

      const sessionId = getHoldSessionId();
      const res = await fetch("/api/bookings/direct", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: resolvedEventId,
          eventName: resolvedEventName,
          date: eventDate,
          time: eventTime,
          block: activeBlock,
          seats: displaySeats,
          seatPrice,
          customerName: profile?.full_name || "Customer",
          customerPhone: profile?.mobile || "9876543210",
          customerEmail: profile?.email || null,
          holdSessionId: sessionId,
          tierName: `${selectedTierName || "SEATED"} (${blockLabel})`,
          bookingMethod: resolvedBookingMethod,
          paymentMethod: resolvedPaymentMethod,
          transactionId: details.transactionId || (isCounter ? `COUNTER_${Date.now()}` : `TXN_SIM_${Date.now()}`),
          reservationId: details.reservationId || "",
          paymentRef: details.paymentRef || "",
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        if (data.code === "RESERVATION_EXPIRED") {
          handleReservationExpired();
          setShowFakePayModal(false);
          setQrNotice(PAYMENT_EXPIRED_MESSAGE);
          throw new Error(PAYMENT_EXPIRED_MESSAGE);
        }
        if (data.code === "SEAT_COLLISION") {
          clearReservation();
          setActiveStep(1);
        }
        if (data.code === "PAYMENT_NOT_VERIFIED") {
          // Money has not been captured yet — keep the popup and the countdown alive
          setQrNotice(
            data.error ||
              "Your payment is still being verified. Your seats stay held while the timer runs."
          );
          throw new Error(data.error || "Payment is still being verified.");
        }
        throw new Error(data.error || "Failed to confirm booking.");
      }

      clearReservation();
      setShowQrModal(false);

      // Clear hold session storage
      try {
        if (typeof window !== "undefined") {
          window.sessionStorage.removeItem("jatra:seatHold");
        }
      } catch (e) {}

      setFakePayState("Booking Confirmed! Redirecting to My Tickets...");

      // Direct success redirect to My Tickets page
      const targetUrl = data.redirectUrl || "/tickets";
      router.push(targetUrl);
      return;
    } catch (err) {
      console.error("Booking confirmation error:", err);
      setShowFakePayModal(false);
      if (err?.code === "SEAT_COLLISION") {
        setErrorMessage(
          err.message ||
            "Seat Collision: One or more selected seats were just booked by another audience member. Please choose alternative seats."
        );
        setActiveStep(1); // Return to Step 1 so customer can pick other seats
      } else {
        setErrorMessage(
          err?.message ||
            "Failed to complete booking transaction. Please try again."
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // The popup's "I have paid" path books only after the server verified the money
  const handleQrVerified = useCallback(
    async (payment = {}) => {
      await handleExecuteBooking({
        bookingMethod: "direct",
        method: "UPI",
        transactionId: payment.transactionId || payment.paymentRef || "",
        paymentRef: payment.paymentRef || "",
        reservationId: reservation?.reservationId || "",
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reservation]
  );

  // Reopen the popup with the same server deadline after a refresh or restart
  useEffect(() => {
    if (!resolvedEventId) return;
    const saved = readActiveReservation();
    if (!saved || saved.eventId !== resolvedEventId || !saved.reservationId) return;
    let cancelled = false;
    const resume = (remainingMs) => {
      setReservation(saved);
      setReservationWindowMs(Math.max(1000, remainingMs));
      setSelectedSeats(saved.seats || []);
      if (saved.block) setActiveBlock(saved.block);
      setShowQrModal(true);
    };
    const storedDeadlineMs = Date.parse(saved.expiresAt || "") || 0;
    fetchReservationStatus({
      eventId: saved.eventId,
      reservationId: saved.reservationId,
      sessionId: getHoldSessionId(),
      seats: (saved.seats || []).join(","),
    })
      .then((res) => {
        if (cancelled) return;
        if (res?.ok && res.status === "active") {
          resume(Math.max(1000, Number(res.remainingMs) || 60000));
        } else if (res?.ok) {
          // The server already released the seats while the app was closed
          handleReservationExpired();
        } else if (storedDeadlineMs > Date.now()) {
          resume(storedDeadlineMs - Date.now());
        } else {
          handleReservationExpired();
        }
      })
      // Offline restart: keep the countdown on the stored deadline and let the
      // popup's status sync correct it as soon as the server is reachable again
      .catch(() => {
        if (cancelled) return;
        if (storedDeadlineMs > Date.now()) resume(storedDeadlineMs - Date.now());
        else handleReservationExpired();
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedEventId]);

  // Android / browser Back must ask before throwing away a live reservation
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isStep1Completed || bookingConfirmed) return;

    window.history.pushState({ jatraBookingGuard: true }, "");
    const onPopState = () => {
      window.history.pushState({ jatraBookingGuard: true }, "");
      setShowCancelConfirm(true);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [isStep1Completed, bookingConfirmed]);

  const expiryInfo = getEventExpiryInfo({ date: eventDate, time: eventTime });

  if (expiryInfo.isExpired) {
    return (
      <div className="flex flex-col items-center justify-center p-8 text-center min-h-[400px] bg-white rounded-3xl border border-slate-200">
        <div className="w-16 h-16 rounded-full bg-rose-100 flex items-center justify-center text-rose-600 text-3xl mb-3 shadow-xs">
          <i className="fa-solid fa-calendar-xmark" />
        </div>
        <h3 className="text-lg font-black text-slate-900 font-brand">Booking Closed</h3>
        <p className="text-xs font-black text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-1.5 mt-2">
          This event is expired on date {expiryInfo.formattedDate}
        </p>
        <p className="text-xs text-slate-500 mt-2 font-medium">
          Ticket reservations cannot be completed for past shows.
        </p>
        <button
          onClick={() => router.push("/events")}
          className="mt-5 bg-[#12193b] hover:bg-[#1a2350] text-white font-extrabold text-xs py-2.5 px-5 rounded-xl shadow-md transition-all active:scale-95"
        >
          View Upcoming Events
        </button>
      </div>
    );
  }

  return (
    <div
      className={`flex flex-col ${
        fullPage ? "min-h-screen" : "max-h-[96vh]"
      } bg-[#f8faff] text-slate-800`}
    >
      {/* ── Booking Confirmed Success Modal ── */}
      {bookingConfirmed && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-300">
          <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl flex flex-col items-center space-y-4 border border-slate-100">
            <div className="w-16 h-16 rounded-full bg-emerald-100 flex items-center justify-center text-emerald-600 shadow-xs">
              <i className="fa-solid fa-circle-check text-4xl" />
            </div>

            <div className="text-center space-y-1">
              <span className="text-[10px] font-black uppercase tracking-wider text-emerald-600 bg-emerald-50 px-3 py-1 rounded-full border border-emerald-200">
                Booking Confirmed & Paid
              </span>
              <h3 className="text-xl font-black text-slate-900 font-brand">
                Tickets Booked Successfully!
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Your seats are reserved and confirmed in Supabase & system.
              </p>
            </div>

            <div className="w-full bg-slate-50 rounded-2xl p-4 border border-slate-200/80 space-y-2 text-xs">
              <div className="flex justify-between items-center pb-2 border-b border-slate-200">
                <span className="text-slate-500 font-bold uppercase text-[10px]">
                  Ticket No
                </span>
                <span className="font-black text-indigo-950 font-mono text-sm">
                  {bookingConfirmed.ticketNumber}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Event</span>
                <span className="font-bold text-slate-900 text-right max-w-[65%] truncate">
                  {bookingConfirmed.event}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Date & Time</span>
                <span className="font-semibold text-slate-800">
                  {bookingConfirmed.date} • {bookingConfirmed.time}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Block & Seats</span>
                <span className="font-black text-amber-700">
                  Block {bookingConfirmed.block} ({bookingConfirmed.seats.join(", ")})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Audience</span>
                <span className="font-semibold text-slate-800">
                  {bookingConfirmed.customerName} (+91 {bookingConfirmed.customerPhone})
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-slate-200">
                <span className="font-bold text-slate-800">Total Paid</span>
                <span className="font-black text-emerald-600 text-sm">
                  ₹{bookingConfirmed.amount.toFixed(2)}
                </span>
              </div>
            </div>

            <div className="w-full space-y-2 pt-2">
              <button
                onClick={() => router.push("/tickets")}
                className="w-full bg-gradient-to-r from-purple-700 to-indigo-800 text-white font-extrabold text-xs py-3.5 rounded-2xl shadow-md flex items-center justify-center gap-2 active:scale-95 transition-transform"
              >
                <i className="fa-solid fa-ticket -rotate-12" />
                <span>View My Tickets</span>
              </button>

              <button
                onClick={() => router.push("/")}
                className="w-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-2.5 rounded-xl transition-colors"
              >
                Return to Home
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Top Header */}
      <div className="px-5 py-3.5 border-b border-slate-200/80 flex items-center justify-between bg-white sticky top-0 z-30 shadow-xs">
        <div className="flex items-center gap-3">
          {onClose && (
            <button
              onClick={onClose}
              className="w-8 h-8 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200 flex items-center justify-center text-xs transition-colors"
              aria-label="Back"
            >
              <i className="fa-solid fa-arrow-left" />
            </button>
          )}
          <div>
            <h1 className="text-base font-black text-slate-900 tracking-tight font-brand">
              TICKET BOOKING FLOW
            </h1>
            <p className="text-[10px] text-slate-500 font-semibold truncate max-w-[240px]">
              {resolvedEventName} &bull; {eventDate || "Upcoming"}
            </p>
          </div>
        </div>

        {/* Profile Pill Header */}
        {profile && (
          <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-full px-2.5 py-1">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span className="text-[10px] font-black text-emerald-800 max-w-[100px] truncate">
              {profile.full_name}
            </span>
          </div>
        )}
      </div>

      {/* ── SEQUENTIAL STEP PROGRESS INDICATOR ── */}
      <div className="bg-white border-b border-slate-200 px-4 py-3 sticky top-[57px] z-20 shadow-xs">
        <div className="max-w-2xl mx-auto flex items-center justify-between gap-1 text-[11px] font-black">
          {/* Step 1: Seat Selection */}
          <button
            onClick={() => setActiveStep(1)}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-xl transition-all cursor-pointer border ${
              activeStep === 1
                ? "bg-indigo-900 text-white border-indigo-900 shadow-xs"
                : isStep1Completed
                ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                : "bg-slate-50 text-slate-400 border-slate-200"
            }`}
          >
            <span
              className={`w-4 h-4 rounded-full text-[9px] flex items-center justify-center font-bold ${
                activeStep === 1
                  ? "bg-white text-indigo-900"
                  : isStep1Completed
                  ? "bg-emerald-600 text-white"
                  : "bg-slate-300 text-slate-700"
              }`}
            >
              {isStep1Completed && activeStep !== 1 ? "✓" : "1"}
            </span>
            <span className="truncate">Seats</span>
          </button>

          <i className="fa-solid fa-angle-right text-[9px] text-slate-300" />

          {/* Step 2: Ticket Details */}
          <button
            onClick={() => isStep1Completed && setActiveStep(2)}
            disabled={!isStep1Completed}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-xl transition-all border ${
              activeStep === 2
                ? "bg-indigo-900 text-white border-indigo-900 shadow-xs cursor-pointer"
                : isStep2Completed
                ? "bg-emerald-50 text-emerald-800 border-emerald-200 cursor-pointer"
                : "bg-slate-100 text-slate-400 border-slate-200 opacity-60 cursor-not-allowed"
            }`}
          >
            <span
              className={`w-4 h-4 rounded-full text-[9px] flex items-center justify-center font-bold ${
                activeStep === 2
                  ? "bg-white text-indigo-900"
                  : isStep2Completed
                  ? "bg-emerald-600 text-white"
                  : "bg-slate-300 text-slate-600"
              }`}
            >
              {!isStep1Completed ? (
                <i className="fa-solid fa-lock text-[7px]" />
              ) : isStep2Completed && activeStep !== 2 ? (
                "✓"
              ) : (
                "2"
              )}
            </span>
            <span className="truncate">Details</span>
          </button>

          <i className="fa-solid fa-angle-right text-[9px] text-slate-300" />

          {/* Step 3: Payment Breakdown */}
          <button
            onClick={() => isStep2Completed && setActiveStep(3)}
            disabled={!isStep2Completed}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-xl transition-all border ${
              activeStep === 3
                ? "bg-indigo-900 text-white border-indigo-900 shadow-xs cursor-pointer"
                : isStep3Completed
                ? "bg-emerald-50 text-emerald-800 border-emerald-200 cursor-pointer"
                : "bg-slate-100 text-slate-400 border-slate-200 opacity-60 cursor-not-allowed"
            }`}
          >
            <span
              className={`w-4 h-4 rounded-full text-[9px] flex items-center justify-center font-bold ${
                activeStep === 3
                  ? "bg-white text-indigo-900"
                  : isStep3Completed
                  ? "bg-emerald-600 text-white"
                  : "bg-slate-300 text-slate-600"
              }`}
            >
              {!isStep2Completed ? (
                <i className="fa-solid fa-lock text-[7px]" />
              ) : isStep3Completed && activeStep !== 3 ? (
                "✓"
              ) : (
                "3"
              )}
            </span>
            <span className="truncate">Payment</span>
          </button>

          <i className="fa-solid fa-angle-right text-[9px] text-slate-300" />

          {/* Step 4: Confirm & Book */}
          <button
            onClick={() => isStep3Completed && setActiveStep(4)}
            disabled={!isStep3Completed}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-xl transition-all border ${
              activeStep === 4
                ? "bg-indigo-900 text-white border-indigo-900 shadow-xs cursor-pointer"
                : "bg-slate-100 text-slate-400 border-slate-200 opacity-60 cursor-not-allowed"
            }`}
          >
            <span
              className={`w-4 h-4 rounded-full text-[9px] flex items-center justify-center font-bold ${
                activeStep === 4
                  ? "bg-white text-indigo-900"
                  : "bg-slate-300 text-slate-600"
              }`}
            >
              {!isStep3Completed ? (
                <i className="fa-solid fa-lock text-[7px]" />
              ) : (
                "4"
              )}
            </span>
            <span className="truncate">Confirm</span>
          </button>
        </div>
      </div>

      {/* Error notification banner */}
      {errorMessage && (
        <div className="mx-4 mt-3 bg-rose-50 border border-rose-200 rounded-2xl p-3 flex items-center gap-2.5 text-xs text-rose-700 font-bold animate-in fade-in">
          <i className="fa-solid fa-circle-exclamation text-rose-500 text-sm flex-shrink-0" />
          <span className="flex-1">{errorMessage}</span>
          <button
            onClick={() => setErrorMessage("")}
            className="text-rose-400 hover:text-rose-700"
          >
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      {/* Main Container */}
      <div className="flex-1 p-4 sm:p-5 max-w-2xl mx-auto w-full space-y-5 pb-32">
        {/* ==============================================================
            SECTION 1: SEAT SELECTION
        ============================================================== */}
        <div
          className={`transition-all ${
            activeStep === 1
              ? "bg-transparent border-0 shadow-none ring-0"
              : isStep1Completed
              ? "bg-white rounded-3xl border border-emerald-200 shadow-xs"
              : "bg-white rounded-3xl border border-slate-200 opacity-80"
          }`}
        >
          {/* Header */}
          <div
            onClick={() => setActiveStep(1)}
            className={`flex items-center justify-between cursor-pointer ${
              activeStep === 1 ? "p-2 sm:p-3 border-0" : "p-4 border-b border-slate-100"
            }`}
          >
            <div className="flex items-center gap-3">
              <span
                className={`w-7 h-7 rounded-full text-xs font-black flex items-center justify-center ${
                  isStep1Completed
                    ? "bg-emerald-600 text-white"
                    : activeStep === 1
                    ? "bg-indigo-900 text-white"
                    : "bg-slate-200 text-slate-600"
                }`}
              >
                {isStep1Completed ? "✓" : "1"}
              </span>
              <div>
                <h2 className="text-sm font-black text-slate-900 font-brand">
                  1. Seat Selection
                </h2>
                <p className="text-[10px] text-slate-500 font-semibold">
                  {isStep1Completed
                    ? `Block ${getBlockName(activeBlock) || activeBlock} • ${quantity} seat${quantity > 1 ? "s" : ""} selected`
                    : "Pick your seats on the seating map"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {isStep1Completed && (
                <span className="text-[10px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                  {quantity} Selected
                </span>
              )}
              <i
                className={`fa-solid fa-chevron-${
                  activeStep === 1 ? "up" : "down"
                } text-xs text-slate-400`}
              />
            </div>
          </div>

          {/* Section Body */}
          {activeStep === 1 && (
            <div className="p-0 sm:p-1 space-y-4">
              {/* Interactive Stage & Block Category Diagram */}
              <div className="rounded-2xl overflow-hidden shadow-xs">
                <BlockCategoryDiagram
                  seatsByBlock={seatsByBlock}
                  activeBlock={activeBlock}
                  onSelectBlock={handleSelectBlock}
                  allowCounterView={true}
                  seatPrice={seatPrice}
                  compact={true}
                  title="Stage & Block Map"
                  eventId={resolvedEventId}
                />
              </div>

              {/* Real Database Seat Row Grid (No Background) */}
              {activeBlock && (
                <div className="w-full">
                  <UserSeatGrid
                    showId={resolvedEventId}
                    eventId={resolvedEventId}
                    activeBlock={activeBlock}
                    selected={selectedSeats}
                    onToggleSeat={toggleSeat}
                    disabled={isActiveBlockCounter}
                    isCounterOnly={isActiveBlockCounter}
                    seatsByBlock={seatsByBlock}
                    loading={loadingSeats}
                    seatPrice={seatPrice}
                  />
                </div>
              )}

              {/* Selected Seats Summary & Proceed to Step 2 */}
              {quantity > 0 && (
                <div className="bg-emerald-50/90 border border-emerald-200 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-black text-emerald-950 font-brand">
                        Block {getBlockName(activeBlock) || activeBlock} &bull; {quantity} Seat{quantity > 1 ? "s" : ""} Selected
                      </p>
                      <p className="text-xs text-emerald-900 font-extrabold mt-0.5">
                        Total Amount: <span className="text-sm font-black text-emerald-950">₹{ticketSubtotal.toFixed(2)}</span>
                        <span className="text-[10px] text-emerald-700 font-medium ml-1.5">
                          ({quantity} &times; {displaySeatPrice})
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (!profile || !profile.full_name) {
                          setShowLoginModal(true);
                          return;
                        }
                        setActiveStep(2);
                      }}
                      className="bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs px-4 py-2.5 rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer active:scale-95 transition-all shrink-0"
                    >
                      <span>Continue &bull; ₹{ticketSubtotal}</span>
                      <i className="fa-solid fa-arrow-right text-[10px]" />
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {selectedSeats.map((s) => {
                      const detail = selectedSeatDetails.find((d) => d.key === s);
                      const label = detail?.seatLabel || s;
                      return (
                        <span
                          key={s}
                          className="bg-white text-emerald-900 border border-emerald-300 text-xs font-black px-2.5 py-1 rounded-lg shadow-2xs flex items-center gap-1.5"
                        >
                          <span>{label}</span>
                          <button
                            type="button"
                            onClick={() => toggleSeat(s)}
                            className="text-emerald-500 hover:text-rose-600 font-bold text-xs ml-0.5 cursor-pointer"
                            title="Deselect seat"
                          >
                            &times;
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ==============================================================
            SECTION 2: TICKET DETAILS & QUANTITY
        ============================================================== */}
        <div
          className={`bg-white rounded-3xl border transition-all ${
            !isStep1Completed
              ? "border-slate-200 bg-slate-50/60 opacity-60"
              : activeStep === 2
              ? "border-indigo-600 shadow-md ring-2 ring-indigo-500/10"
              : isStep2Completed
              ? "border-emerald-200 shadow-xs"
              : "border-slate-200"
          }`}
        >
          {/* Header */}
          <div
            onClick={() => isStep1Completed && setActiveStep(2)}
            className={`p-4 flex items-center justify-between ${
              isStep1Completed ? "cursor-pointer" : "cursor-not-allowed"
            } border-b border-slate-100`}
          >
            <div className="flex items-center gap-3">
              <span
                className={`w-7 h-7 rounded-full text-xs font-black flex items-center justify-center ${
                  !isStep1Completed
                    ? "bg-slate-200 text-slate-400"
                    : isStep2Completed
                    ? "bg-emerald-600 text-white"
                    : activeStep === 2
                    ? "bg-indigo-900 text-white"
                    : "bg-slate-200 text-slate-600"
                }`}
              >
                {!isStep1Completed ? (
                  <i className="fa-solid fa-lock text-[9px]" />
                ) : isStep2Completed ? (
                  "✓"
                ) : (
                  "2"
                )}
              </span>
              <div>
                <h2 className="text-sm font-black text-slate-900 font-brand">
                  2. Ticket Details & Quantity
                </h2>
                <p className="text-[10px] text-slate-500 font-semibold">
                  {!isStep1Completed
                    ? "Complete seat selection to unlock"
                    : `Ticket subtotal: ₹${ticketSubtotal} &bull; Profile linked`}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {isStep2Completed && (
                <span className="text-[10px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                  Verified
                </span>
              )}
              <i
                className={`fa-solid fa-chevron-${
                  activeStep === 2 ? "up" : "down"
                } text-xs text-slate-400`}
              />
            </div>
          </div>

          {/* Section Body */}
          {activeStep === 2 && isStep1Completed && (
            <div className="p-4 space-y-4">
              {/* Ticket Breakdown Card */}
              <div className="bg-indigo-50/50 border border-indigo-100 rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="text-[10px] font-black uppercase text-indigo-700 bg-indigo-100/80 px-2 py-0.5 rounded-md">
                      Category
                    </span>
                    <h3 className="text-sm font-black text-slate-900 font-brand mt-1">
                      {selectedTierName || "SEATED"} (Block {getBlockName(activeBlock) || activeBlock})
                    </h3>
                  </div>
                  <div className="text-right">
                    <p className="text-[10px] text-slate-500 font-bold uppercase">
                      Price Per Ticket
                    </p>
                    <p className="text-base font-black text-slate-900 font-brand">
                      {displaySeatPrice}
                    </p>
                  </div>
                </div>

                <div className="border-t border-indigo-100 pt-2.5 flex items-center justify-between text-xs">
                  <div>
                    <span className="text-slate-600 font-semibold">
                      Quantity:
                    </span>{" "}
                    <span className="font-black text-slate-900 font-brand">
                      {quantity} Ticket{quantity > 1 ? "s" : ""}
                    </span>
                    <p className="text-[10px] text-slate-500 font-medium">
                      Seats: {selectedSeats.join(", ")}
                    </p>
                  </div>
                  <div className="text-right">
                    <span className="text-[10px] text-slate-500 font-bold uppercase block">
                      Subtotal
                    </span>
                    <span className="text-base font-black text-indigo-900 font-brand">
                      ₹{ticketSubtotal.toFixed(2)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Customer Profile Details (Loaded Automatically) */}
              <div className="bg-emerald-50/60 border border-emerald-200/90 rounded-2xl p-4 space-y-2">
                <div className="flex items-center gap-2 text-emerald-800">
                  <i className="fa-solid fa-circle-check text-emerald-600 text-sm" />
                  <span className="text-xs font-black uppercase tracking-wide">
                    Saved Customer Profile Loaded
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-1">
                  <div className="bg-white/80 rounded-xl p-2.5 border border-emerald-100">
                    <span className="text-[10px] text-slate-400 font-bold uppercase block">
                      Full Name
                    </span>
                    <span className="font-black text-slate-900 text-xs">
                      {profile?.full_name || "—"}
                    </span>
                  </div>

                  <div className="bg-white/80 rounded-xl p-2.5 border border-emerald-100">
                    <span className="text-[10px] text-slate-400 font-bold uppercase block">
                      Mobile Number
                    </span>
                    <span className="font-black text-slate-900 text-xs">
                      +91 {profile?.mobile || "—"}
                    </span>
                  </div>
                </div>

                <p className="text-[10px] text-emerald-700 font-medium">
                  &bull; Loaded automatically from your profile. No need to fill details again.
                </p>
              </div>

              {/* Step 2 Completion Button */}
              <button
                type="button"
                onClick={() => setActiveStep(3)}
                className="w-full bg-indigo-900 hover:bg-indigo-950 text-white font-extrabold text-xs py-3 rounded-2xl shadow-sm flex items-center justify-center gap-2 active:scale-98 transition-all cursor-pointer"
              >
                <span>Proceed to Payment Breakdown</span>
                <i className="fa-solid fa-chevron-right text-[10px]" />
              </button>
            </div>
          )}
        </div>

        {/* ==============================================================
            SECTION 3: AUTOMATIC PAYMENT BREAKDOWN
        ============================================================== */}
        <div
          className={`bg-white rounded-3xl border transition-all ${
            !isStep2Completed
              ? "border-slate-200 bg-slate-50/60 opacity-60"
              : activeStep === 3
              ? "border-indigo-600 shadow-md ring-2 ring-indigo-500/10"
              : isStep3Completed
              ? "border-emerald-200 shadow-xs"
              : "border-slate-200"
          }`}
        >
          {/* Header */}
          <div
            onClick={() => isStep2Completed && setActiveStep(3)}
            className={`p-4 flex items-center justify-between ${
              isStep2Completed ? "cursor-pointer" : "cursor-not-allowed"
            } border-b border-slate-100`}
          >
            <div className="flex items-center gap-3">
              <span
                className={`w-7 h-7 rounded-full text-xs font-black flex items-center justify-center ${
                  !isStep2Completed
                    ? "bg-slate-200 text-slate-400"
                    : isStep3Completed
                    ? "bg-emerald-600 text-white"
                    : activeStep === 3
                    ? "bg-indigo-900 text-white"
                    : "bg-slate-200 text-slate-600"
                }`}
              >
                {!isStep2Completed ? (
                  <i className="fa-solid fa-lock text-[9px]" />
                ) : isStep3Completed ? (
                  "✓"
                ) : (
                  "3"
                )}
              </span>
              <div>
                <h2 className="text-sm font-black text-slate-900 font-brand">
                  3. Payment Breakdown
                </h2>
                <p className="text-[10px] text-slate-500 font-semibold">
                  {!isStep2Completed
                    ? "Complete previous step to calculate"
                    : `Total Payable: ₹${totalAmountPayable.toFixed(2)}`}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {isStep3Completed && (
                <span className="text-[10px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                  Calculated
                </span>
              )}
              <i
                className={`fa-solid fa-chevron-${
                  activeStep === 3 ? "up" : "down"
                } text-xs text-slate-400`}
              />
            </div>
          </div>

          {/* Section Body */}
          {activeStep === 3 && isStep2Completed && (
            <div className="p-4 space-y-4">
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2.5 text-xs">
                {/* Itemized Calculation */}
                <div className="flex items-center justify-between text-slate-600">
                  <span>
                    Ticket Subtotal ({quantity} &times; {displaySeatPrice})
                  </span>
                  <span className="font-bold text-slate-900">
                    ₹{pricing.ticketAmount.toFixed(2)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-slate-600">
                  <span className="flex items-center gap-1">
                    <span>Convenience Fee</span>
                    <span className="text-[10px] text-slate-400 font-medium">
                      (2.70%)
                    </span>
                  </span>
                  <span className="font-semibold text-slate-800">
                    ₹{pricing.convenienceFee.toFixed(2)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-slate-600">
                  <span className="flex items-center gap-1">
                    <span>GST on Convenience Fee</span>
                    <span className="text-[10px] text-slate-400 font-medium">
                      (18%)
                    </span>
                  </span>
                  <span className="font-semibold text-slate-800">
                    ₹{pricing.gstOnConvenienceFee.toFixed(2)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-slate-600">
                  <span>Platform Charge</span>
                  <span className="font-semibold text-slate-800">
                    ₹{pricing.platformCharge.toFixed(2)}
                  </span>
                </div>

                {/* Total Payable */}
                <div className="border-t border-slate-200 pt-3 flex items-center justify-between">
                  <div>
                    <span className="text-xs font-black text-slate-900 block font-brand">
                      Total Amount Payable
                    </span>
                    <span className="text-[9px] text-slate-400 font-semibold">
                      All fees & GST included &bull; Instant confirmation
                    </span>
                  </div>
                  <span className="text-lg font-black text-emerald-600 font-brand">
                    ₹{totalAmountPayable.toFixed(2)}
                  </span>
                </div>
              </div>

              {/* Step 3 Completion Button */}
              <button
                type="button"
                onClick={() => setActiveStep(4)}
                className="w-full bg-indigo-900 hover:bg-indigo-950 text-white font-extrabold text-xs py-3 rounded-2xl shadow-sm flex items-center justify-center gap-2 active:scale-98 transition-all cursor-pointer"
              >
                <span>Proceed to Confirm & Book</span>
                <i className="fa-solid fa-chevron-right text-[10px]" />
              </button>
            </div>
          )}
        </div>

        {/* ==============================================================
            SECTION 4: CONFIRM & BOOK
        ============================================================== */}
        <div
          className={`bg-white rounded-3xl border transition-all ${
            !isStep3Completed
              ? "border-slate-200 bg-slate-50/60 opacity-60"
              : activeStep === 4
              ? "border-indigo-600 shadow-md ring-2 ring-indigo-500/10"
              : "border-slate-200"
          }`}
        >
          {/* Header */}
          <div
            onClick={() => isStep3Completed && setActiveStep(4)}
            className={`p-4 flex items-center justify-between ${
              isStep3Completed ? "cursor-pointer" : "cursor-not-allowed"
            } border-b border-slate-100`}
          >
            <div className="flex items-center gap-3">
              <span
                className={`w-7 h-7 rounded-full text-xs font-black flex items-center justify-center ${
                  !isStep3Completed
                    ? "bg-slate-200 text-slate-400"
                    : activeStep === 4
                    ? "bg-indigo-900 text-white"
                    : "bg-slate-200 text-slate-600"
                }`}
              >
                {!isStep3Completed ? (
                  <i className="fa-solid fa-lock text-[9px]" />
                ) : (
                  "4"
                )}
              </span>
              <div>
                <h2 className="text-sm font-black text-slate-900 font-brand">
                  4. Confirm & Book
                </h2>
                <p className="text-[10px] text-slate-500 font-semibold">
                  {!isStep3Completed
                    ? "Complete previous steps to unlock payment"
                    : "Select payment method and finalize ticket booking"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <i
                className={`fa-solid fa-chevron-${
                  activeStep === 4 ? "up" : "down"
                } text-xs text-slate-400`}
              />
            </div>
          </div>

          {/* Section Body */}
          {activeStep === 4 && isStep3Completed && (
            <div className="p-4 space-y-4">
              {/* Booking & Confirmation Method */}
              <div className="space-y-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                  Select Booking Method:
                </p>
                <div className="space-y-2">
                  {[
                    {
                      id: "direct",
                      name: "Direct Instant Booking",
                      badge: "Active • Direct",
                      description: "Direct ticket confirmation without payment gateway",
                      icon: "fa-bolt-lightning text-amber-500",
                    },
                    {
                      id: "counter",
                      name: "Pay at Entry Gate / Counter",
                      badge: "Available",
                      description: "Book seats now, show e-ticket and pay at counter",
                      icon: "fa-store text-emerald-600",
                    },
                  ].map((m) => (
                    <label
                      key={m.id}
                      onClick={() => setPaymentMethod(m.id)}
                      className={`flex items-center justify-between p-3 rounded-2xl border cursor-pointer transition-all ${
                        paymentMethod === m.id || (paymentMethod !== "counter" && m.id === "direct")
                          ? "border-indigo-600 bg-indigo-50/40 shadow-xs"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-xl bg-slate-100 flex items-center justify-center text-sm">
                          <i className={`fa-solid ${m.icon}`} />
                        </div>
                        <div>
                          <p className="text-xs font-black text-slate-900 leading-tight">
                            {m.name}
                          </p>
                          <span className="text-[9px] font-bold text-slate-400">
                            {m.description}
                          </span>
                        </div>
                      </div>
                      <input
                        type="radio"
                        checked={paymentMethod === m.id || (paymentMethod !== "counter" && m.id === "direct")}
                        readOnly
                        className="text-indigo-600 focus:ring-indigo-500"
                      />
                    </label>
                  ))}
                </div>
              </div>

              {/* Safety notice */}
              <div className="flex items-center gap-2 bg-emerald-50 rounded-xl p-2.5 text-[10px] text-emerald-800 font-semibold border border-emerald-200/60">
                <i className="fa-solid fa-circle-check text-emerald-600 text-xs" />
                <span>
                  Direct Booking Enabled: Your seats are reserved and tickets issued immediately.
                </span>
              </div>

              {/* Confirm & Book Action Button */}
              <button
                type="button"
                onClick={handleConfirmAndBook}
                disabled={!isStep4Enabled || isSubmitting}
                className="w-full bg-gradient-to-r from-purple-700 via-indigo-800 to-indigo-900 hover:brightness-105 text-white font-extrabold text-sm py-3.5 rounded-2xl shadow-lg shadow-indigo-900/20 flex items-center justify-center gap-2 active:scale-98 transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {isSubmitting ? (
                  <>
                    <i className="fa-solid fa-spinner fa-spin text-sm" />
                    <span>Confirming & Booking Ticket...</span>
                  </>
                ) : (
                  <>
                    <i className="fa-solid fa-ticket text-xs" />
                    <span>
                      Confirm & Book Ticket &bull; ₹{totalAmountPayable.toFixed(2)}
                    </span>
                    <i className="fa-solid fa-chevron-right text-xs ml-0.5" />
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Floating Bottom Action Strip (Always visible when activeStep < 4 and seats are selected) */}
      {isStep1Completed && !bookingConfirmed && (
        <div className="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200/90 px-4 py-2.5 sm:py-3 shadow-[0_-4px_24px_rgba(0,0,0,0.09)] z-30">
          <div className="max-w-2xl mx-auto space-y-2">
            {/* Top: Selected Seat Tabs (Suitable, scrollable) */}
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none flex-nowrap whitespace-nowrap py-0.5">
              {selectedSeats.map((s) => {
                const detail = selectedSeatDetails.find((d) => d.key === s);
                const label = detail?.seatLabel || s;
                return (
                  <span
                    key={s}
                    className="inline-flex items-center gap-1.5 bg-amber-50 text-amber-900 border border-amber-300 font-extrabold text-[11px] px-2.5 py-0.5 rounded-lg shrink-0 shadow-2xs"
                  >
                    <span>{label}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSeat(s);
                      }}
                      className="text-amber-600 hover:text-rose-600 font-bold text-xs cursor-pointer select-none leading-none"
                      title="Deselect seat"
                    >
                      &times;
                    </button>
                  </span>
                );
              })}
            </div>

            {!bookingReady && (
              <p className="text-[10px] font-bold text-amber-700 flex items-center gap-1.5">
                <i className="fa-solid fa-circle-exclamation" />
                <span>Pending: {pendingStep}</span>
              </p>
            )}

            {/* Below: Left side Total Amount & Right side Confirm & Book */}
            <div className="flex items-center justify-between gap-4 pt-1.5 border-t border-slate-100">
              <div>
                <span className="text-[10px] uppercase font-bold text-slate-500 block tracking-wider">
                  {activeStep < 3
                    ? `Total Amount (${quantity} Seat${quantity > 1 ? "s" : ""})`
                    : `Total Payable (${quantity} Seat${quantity > 1 ? "s" : ""})`}
                </span>
                <span className="text-base sm:text-lg font-black text-emerald-600 font-brand leading-tight block">
                  {activeStep < 3
                    ? `₹${ticketSubtotal.toFixed(2)}`
                    : `₹${totalAmountPayable.toFixed(2)}`}
                </span>
              </div>

              <button
                type="button"
                onClick={handleConfirmAndBook}
                disabled={!bookingReady || isSubmitting}
                className={`font-extrabold text-xs sm:text-sm py-2.5 px-4 sm:px-6 rounded-2xl flex items-center gap-2 transition-all shrink-0 ${
                  bookingReady && !isSubmitting
                    ? "bg-indigo-900 hover:bg-indigo-950 text-white shadow-md active:scale-95 cursor-pointer"
                    : "bg-slate-200 text-slate-400 cursor-not-allowed"
                }`}
              >
                <span>
                  {isSubmitting
                    ? "Confirming..."
                    : `Confirm & Book • ₹${totalAmountPayable.toFixed(2)}`}
                </span>
                <i
                  className={`fa-solid ${
                    bookingReady ? "fa-arrow-right" : "fa-lock"
                  } text-[10px]`}
                />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fake Payment Modal */}
      <FakePaymentModal
        isOpen={showFakePayModal}
        onClose={() =>
          reservation || selectedSeats.length > 0
            ? setShowCancelConfirm(true)
            : setShowFakePayModal(false)
        }
        onConfirmPayment={handleExecuteBooking}
        amount={totalAmountPayable}
        eventName={resolvedEventName}
        block={getBlockName(activeBlock) || activeBlock}
        seats={selectedSeats}
        customerName={profile?.full_name || "Customer"}
        customerPhone={profile?.mobile || ""}
        loading={isSubmitting}
        processingState={fakePayState}
      />

      {/* Payment QR popup with the server-validated countdown */}
      <PaymentQrModal
        isOpen={showQrModal}
        eventId={resolvedEventId}
        block={activeBlock || ""}
        seats={reservation?.seats || []}
        seatPrice={reservation?.seatPrice ?? seatPrice}
        reservationId={reservation?.reservationId || ""}
        sessionId={getHoldSessionId()}
        amount={totalAmountPayable}
        eventName={resolvedEventName}
        initialRemainingMs={reservationWindowMs}
        externalNotice={qrNotice}
        isSubmitting={isSubmitting}
        onVerified={handleQrVerified}
        onExpired={handleReservationExpired}
        onRequestClose={() => setShowCancelConfirm(true)}
      />

      {/* Cancel-booking confirmation (Back button, popup close, cancel action) */}
      {showCancelConfirm && (
        <div className="fixed inset-0 z-[170] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 font-sans">
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center text-base shrink-0">
                <i className="fa-solid fa-circle-exclamation" />
              </div>
              <div>
                <h4 className="text-sm font-black text-slate-900 font-brand leading-snug">
                  Are you sure you want to cancel this booking?
                </h4>
                <p className="text-[11px] text-slate-500 font-medium mt-1 leading-snug">
                  Your selected seats will be released and made available to other customers.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setShowCancelConfirm(false)}
                className="bg-indigo-900 hover:bg-indigo-950 text-white font-extrabold text-xs py-2.5 rounded-2xl transition-all active:scale-95 cursor-pointer"
              >
                Continue Booking
              </button>
              <button
                type="button"
                onClick={() => cancelBooking(() => (fullPage ? onClose?.() : undefined))}
                className="bg-rose-600 hover:bg-rose-700 text-white font-extrabold text-xs py-2.5 rounded-2xl transition-all active:scale-95 cursor-pointer"
              >
                Yes, Cancel Booking
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Login Required Modal */}
      <LoginRequiredModal
        isOpen={showLoginModal}
        onClose={() => setShowLoginModal(false)}
        title="Please Register or Log In First"
        message="You can freely explore all seat rows, stage layout, and event details. Please register or log in first, then you can book seat tickets."
        actionText="Register / Log In to Book"
      />
    </div>
  );
}
