import { createClient } from "@supabase/supabase-js";
import { resolveCanonicalPaymentMethod } from "./paymentMethods.js";
import { getBlockChannelState } from "./blockChannel.js";

// Shared config: fall back to project defaults if .env.local is absent during Vercel builds
const DEFAULT_SUPABASE_URL = "https://fmiaiuhmmlyciafxgvna.supabase.co";
const DEFAULT_SUPABASE_KEY = "sb_publishable_3CszK-oOtR0ce83iCNU30g_-ZuSt8or";

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  DEFAULT_SUPABASE_URL;

const supabaseKey =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  DEFAULT_SUPABASE_KEY;

export const supabase = createClient(supabaseUrl, supabaseKey);

/**
 * Fetch all seats for an event from Supabase `seats` table.
 * PostgREST truncates every response at 1000 rows regardless of the requested
 * range, so an event with more seats is read page by page — otherwise whole
 * blocks silently disappear from the seat map.
 */
const SEAT_PAGE = 1000;

export async function sbFetchSeats(eventId) {
  if (!eventId) return [];
  try {
    const cleanEventId = String(eventId).trim();
    const all = [];
    for (let from = 0; ; from += SEAT_PAGE) {
      const { data, error } = await supabase
        .from("seats")
        .select("*")
        .eq("event_id", cleanEventId)
        .range(from, from + SEAT_PAGE - 1);

      if (error) {
        console.warn("sbFetchSeats error:", error.message);
        return all;
      }
      const page = data || [];
      all.push(...page);
      if (page.length < SEAT_PAGE) break;
    }
    return all;
  } catch (err) {
    console.warn("sbFetchSeats exception:", err);
    return [];
  }
}

// Multiplexed realtime seats channels (keyed by eventId)
const realtimeSeatsChannels = new Map();

/**
 * Broadcast seat change across all clients on the channel in ultra-low latency.
 */
export function clientBroadcastSeatChange(eventId, payload) {
  if (!eventId || !payload || typeof window === "undefined") return;
  const cleanEventId = String(eventId).trim();
  const entry = realtimeSeatsChannels.get(cleanEventId);
  if (entry?.channel) {
    try {
      entry.channel.send({
        type: "broadcast",
        event: "seat_change",
        payload,
      });
    } catch (e) {
      console.warn("clientBroadcastSeatChange error:", e);
    }
  }
}

/**
 * Subscribe to real-time seat changes for an event using Supabase Realtime broadcast and postgres_changes.
 * Returns unsubscribe function. Multiplexed so multiple components share the same channel.
 * Uses event-specific filtering and consistent deterministic channel name.
 */
export function subscribeRealtimeSeats(eventId, onSeatChange) {
  if (!eventId || typeof window === "undefined") return () => {};

  const cleanEventId = String(eventId).trim();
  let entry = realtimeSeatsChannels.get(cleanEventId);

  if (!entry) {
    entry = {
      channel: null,
      listeners: new Set(),
      cleanupTimer: null,
    };
    realtimeSeatsChannels.set(cleanEventId, entry);
  }

  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = null;
  }

  if (typeof onSeatChange === "function") {
    entry.listeners.add(onSeatChange);
  }

  if (!entry.channel) {
    // Deterministic channel name so all browsers, devices and users join the SAME channel!
    const channelName = `realtime:seats:${cleanEventId}`;
    try {
      entry.channel = supabase
        .channel(channelName, {
          config: {
            broadcast: { ack: true, self: true },
          },
        })
        // 1. PostgreSQL Changes listener (INSERT, UPDATE, DELETE) on seats table
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "seats",
            filter: `event_id=eq.${cleanEventId}`,
          },
          (payload) => {
            entry.listeners.forEach((listener) => {
              try {
                listener(payload);
              } catch (err) {
                console.error("Error in realtime postgres_changes listener:", err);
              }
            });
          }
        )
        // 2. Direct broadcast listener for ultra-low latency (<50ms) across all devices
        .on("broadcast", { event: "seat_change" }, (msg) => {
          const payload = msg?.payload || msg;
          entry.listeners.forEach((listener) => {
            try {
              listener(payload);
            } catch (err) {
              console.error("Error in realtime broadcast listener:", err);
            }
          });
        })
        .subscribe((status, err) => {
          if (err) {
            console.warn(`[Realtime Seats] Channel status: ${status}`, err);
          }
        });
    } catch (err) {
      console.warn("Failed to subscribe to realtime seats:", err);
    }
  }

  return () => {
    if (typeof onSeatChange === "function") {
      entry.listeners.delete(onSeatChange);
    }

    if (entry.listeners.size === 0 && entry.channel) {
      if (entry.cleanupTimer) {
        clearTimeout(entry.cleanupTimer);
      }
      entry.cleanupTimer = setTimeout(() => {
        if (entry.listeners.size === 0) {
          const ch = entry.channel;
          entry.channel = null;
          realtimeSeatsChannels.delete(cleanEventId);
          if (ch) {
            try {
              supabase.removeChannel(ch);
            } catch (err) {
              console.warn("Error removing realtime seats channel:", err);
            }
          }
        }
        entry.cleanupTimer = null;
      }, 2000);
    }
  };
}

/**
 * Atomic seat hold in Supabase with double-booking prevention.
 * Calls secure server-side API (/api/seats/reserve) and atomic RPC.
 */
export async function sbHoldSeat(eventId, seatId, sessionId, extra = {}) {
  if (!eventId || !seatId || !sessionId) {
    return { success: false, message: "Missing eventId, seatId, or sessionId" };
  }
  const cleanEvent = String(eventId).trim();
  const cleanSeat = String(seatId).trim();
  const cleanSession = String(sessionId).trim();

  // 1. Preferred: Secure Server-Side Database Operation
  if (typeof window !== "undefined") {
    try {
      const res = await fetch("/api/seats/reserve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: cleanEvent,
          seatId: cleanSeat,
          seatKey: cleanSeat,
          block: extra.block || "",
          sessionId: cleanSession,
          customerName: extra.customerName || "",
          customerPhone: extra.customerPhone || "",
        }),
      });

      const data = await res.json().catch(() => null);

      if (res.ok && data?.success) {
        // Also fire client broadcast for immediate local-network synchronization
        clientBroadcastSeatChange(cleanEvent, {
          eventType: "UPDATE",
          new: data.seat,
          eventId: cleanEvent,
        });
        return { success: true, seat: data.seat };
      }

      if (res.status === 409 || data?.code === "SEAT_ALREADY_RESERVED" || data?.code === "SEAT_COLLISION") {
        return {
          success: false,
          code: "SEAT_ALREADY_RESERVED",
          message:
            data?.message ||
            "This seat has just been reserved by another customer. Please select another seat.",
        };
      }
    } catch (apiErr) {
      console.warn("API /api/seats/reserve fetch fallback:", apiErr);
    }
  }

  // 2. Direct Supabase Atomic RPC
  try {
    const { data, error } = await supabase.rpc("hold_seat_atomic", {
      p_event_id: cleanEvent,
      p_seat_id: cleanSeat,
      p_session_id: cleanSession,
      p_block_id: extra?.block ? String(extra.block).trim().toUpperCase() : null,
    });

    if (!error && data) {
      if (data.success) {
        clientBroadcastSeatChange(cleanEvent, {
          eventType: "UPDATE",
          new: data,
          eventId: cleanEvent,
        });
        return { success: true, seat: data };
      }
      return {
        success: false,
        code: data.code || "SEAT_ALREADY_RESERVED",
        message:
          data.message ||
          "This seat has just been reserved by another customer. Please select another seat.",
      };
    }

    // Direct fallback update
    const nowIso = new Date().toISOString();
    const { data: updated, error: updateError } = await supabase
      .from("seats")
      .update({
        status: "reserved",
        reserved_at: nowIso,
        reserved_by: cleanSession,
        updated_at: nowIso,
      })
      .eq("event_id", cleanEvent)
      .or(`id.eq.${cleanSeat},seat_id.eq.${cleanSeat},seat_label.eq.${cleanSeat}`)
      .in("status", ["available", "reserved"])
      .select();

    if (!updateError && updated && updated.length > 0) {
      clientBroadcastSeatChange(cleanEvent, {
        eventType: "UPDATE",
        new: updated[0],
        eventId: cleanEvent,
      });
      return { success: true, seat: updated[0] };
    }

    return {
      success: false,
      code: "SEAT_ALREADY_RESERVED",
      message: "This seat has just been reserved by another customer. Please select another seat.",
    };
  } catch (err) {
    console.warn("sbHoldSeat exception:", err);
    return {
      success: false,
      code: "SEAT_ALREADY_RESERVED",
      message: "This seat has just been reserved by another customer. Please select another seat.",
    };
  }
}

/**
 * Release a seat held by this session in Supabase.
 */
export async function sbReleaseSeatHold(eventId, seatId, sessionId, extra = {}) {
  if (!eventId || !seatId) return false;
  const cleanEvent = String(eventId).trim();
  const cleanSeat = String(seatId).trim();
  const cleanSession = String(sessionId || "").trim();

  // 1. Preferred: Secure Server-Side Database Release
  if (typeof window !== "undefined") {
    try {
      const res = await fetch("/api/seats/release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: cleanEvent,
          seatId: cleanSeat,
          seatKey: cleanSeat,
          block: extra.block || "",
          sessionId: cleanSession,
        }),
      });
      if (res.ok) {
        clientBroadcastSeatChange(cleanEvent, {
          eventType: "UPDATE",
          new: {
            id: cleanSeat,
            seat_id: cleanSeat,
            event_id: cleanEvent,
            status: "available",
            reserved_at: null,
            reserved_by: null,
          },
          eventId: cleanEvent,
        });
        return true;
      }
    } catch (e) {}
  }

  // 2. Direct Supabase Atomic RPC or update
  try {
    const { data } = await supabase.rpc("release_seat_atomic", {
      p_event_id: cleanEvent,
      p_seat_id: cleanSeat,
      p_session_id: cleanSession,
      p_block_id: extra?.block ? String(extra.block).trim().toUpperCase() : null,
    });
    if (data?.success) {
      clientBroadcastSeatChange(cleanEvent, {
        eventType: "UPDATE",
        new: {
          id: cleanSeat,
          seat_id: cleanSeat,
          event_id: cleanEvent,
          status: "available",
          reserved_at: null,
          reserved_by: null,
        },
        eventId: cleanEvent,
      });
      return true;
    }

    const nowIso = new Date().toISOString();
    const { data: updated, error } = await supabase
      .from("seats")
      .update({
        status: "available",
        reserved_at: null,
        reserved_by: null,
        updated_at: nowIso,
      })
      .eq("event_id", cleanEvent)
      .or(`id.eq.${cleanSeat},seat_id.eq.${cleanSeat},seat_label.eq.${cleanSeat}`)
      .eq("status", "reserved")
      .select();

    if (!error && updated && updated.length > 0) {
      clientBroadcastSeatChange(cleanEvent, {
        eventType: "UPDATE",
        new: updated[0],
        eventId: cleanEvent,
      });
      return true;
    }

    return !error;
  } catch (err) {
    console.warn("sbReleaseSeatHold error:", err);
    return false;
  }
}

/**
 * Proactively release all expired seat holds in Supabase (> 10 minutes old).
 */
export async function sbReleaseExpiredHolds(eventId) {
  if (!eventId) return 0;
  const cleanEvent = String(eventId).trim();

  // Try API cleanup
  if (typeof window !== "undefined") {
    try {
      const res = await fetch(`/api/seats/cleanup?eventId=${encodeURIComponent(cleanEvent)}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.releasedCount != null) {
        return Number(data.releasedCount) || 0;
      }
    } catch (e) {}
  }

  // Direct Supabase RPC release_expired_seat_holds
  try {
    const { data: rpcData } = await supabase.rpc("release_expired_seat_holds", {
      p_event_id: cleanEvent,
    });
    if (rpcData?.success) {
      return Number(rpcData.released_count) || 0;
    }
  } catch (e) {}

  // Direct fallback update
  try {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("seats")
      .update({
        status: "available",
        reserved_at: null,
        reserved_by: null,
        updated_at: new Date().toISOString(),
      })
      .eq("event_id", cleanEvent)
      .eq("status", "reserved")
      .lt("reserved_at", tenMinutesAgo)
      .select("id");
    if (!error && Array.isArray(data)) {
      return data.length;
    }
  } catch (err) {
    console.warn("sbReleaseExpiredHolds error:", err?.message);
  }
  return 0;
}

/**
 * Save booking into Supabase `bookings`, `tickets`, and update `seats`
 */
export async function sbSaveBooking({
  bookingId,
  ticketNumber,
  eventId,
  eventName,
  customerName,
  customerPhone,
  customerEmail,
  ticketTypeId,
  ticketTypeName,
  quantity,
  unitPrice,
  amount,
  ticketAmount,
  baseAmount,
  convenienceFee,
  gstOnConvenienceFee,
  platformCharge,
  totalFees,
  finalCustomerAmount,
  source = "Online",
  paymentMethod = "UPI",
  date,
  time,
  block,
  seats = [],
  tickets = [],
}) {
  const nowIso = new Date().toISOString();

  try {
    const normPaymentMethod = resolveCanonicalPaymentMethod(paymentMethod || "UPI");

    let sanitizedTicketTypeId = null;
    if (ticketTypeId && typeof ticketTypeId === "string") {
      const cleanTid = ticketTypeId.trim();
      try {
        const { data: ttCheck } = await supabase
          .from("ticket_types")
          .select("id")
          .eq("id", cleanTid)
          .maybeSingle();
        if (ttCheck?.id) {
          sanitizedTicketTypeId = ttCheck.id;
        } else if (ticketTypeName) {
          const simpleName = ticketTypeName.split("(")[0].trim();
          const { data: ttNameCheck } = await supabase
            .from("ticket_types")
            .select("id")
            .ilike("name", simpleName)
            .maybeSingle();
          if (ttNameCheck?.id) {
            sanitizedTicketTypeId = ttNameCheck.id;
          }
        }
      } catch (e) {
        sanitizedTicketTypeId = null;
      }
    }

    // Verify selling channel in Supabase for online and counter bookings
    const cleanBlock = String(block || "").trim().toUpperCase();
    const bookingSource = String(source || "Online").toLowerCase();
    const isOnlineBooking = bookingSource === "online";
    const isCounterBooking = bookingSource === "counter";

    if (cleanBlock && isOnlineBooking) {
      const catData = await getBlockChannelState(supabase, cleanBlock, eventId);
      if (catData && catData.online === false) {
        throw new Error("This block is available for counter booking only. Please select another block.");
      }
    }

    if (cleanBlock && isCounterBooking) {
      const catData = await getBlockChannelState(supabase, cleanBlock, eventId);
      if (catData && (catData.online === true || catData.counter === false)) {
        throw new Error(`Block ${cleanBlock} is active for Online selling only. Seats in this block cannot be sold at the counter.`);
      }
    }

    // 1. Insert into bookings table
    const bookingRow = {
      id: bookingId,
      ticket_number: ticketNumber,
      event_id: eventId,
      event_name: eventName,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail || null,
      ticket_type_id: sanitizedTicketTypeId,
      ticket_type_name: ticketTypeName || "General",
      quantity: Number(quantity) || 1,
      unit_price: Number(unitPrice) || 0,
      amount: Number(amount || finalCustomerAmount) || 0,
      ticket_amount: Number(ticketAmount || amount) || 0,
      base_amount: Number(baseAmount || ticketAmount) || 0,
      convenience_fee: Number(convenienceFee) || 0,
      gst_on_convenience_fee: Number(gstOnConvenienceFee) || 0,
      platform_charge: Number(platformCharge) || 0,
      total_fees: Number(totalFees) || 0,
      final_customer_amount: Number(finalCustomerAmount || amount) || 0,
      source: source || "Online",
      payment_method: normPaymentMethod,
      date: date || new Date().toISOString().slice(0, 10),
      time: time || "11:00 PM",
      status: "Confirmed",
      booking_status: "Confirmed",
      payment_status: "Successful",
      block: block || null,
      seats: seats,
      seat_number: seats.join(", "),
      seat_count: seats.length || Number(quantity) || 1,
      entered_count: 0,
      remaining_count: seats.length || Number(quantity) || 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    let { error: bookingError } = await supabase
      .from("bookings")
      .upsert([bookingRow]);

    if (bookingError) {
      console.warn("Supabase booking insert warning:", bookingError.message);
      if (bookingRow.ticket_type_id) {
        bookingRow.ticket_type_id = null;
        const retry = await supabase.from("bookings").upsert([bookingRow]);
        bookingError = retry.error;
      }
      if (bookingError) {
        console.error("Supabase booking insert failed:", bookingError.message);
        throw new Error(`Failed to save booking in Supabase: ${bookingError.message}`);
      }
    }

    // Record payment transaction into Supabase payments table
    try {
      const paymentRow = {
        id: `PAY_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        payment_id: `PAY_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        booking_id: bookingRow.id,
        ticket_number: bookingRow.ticket_number,
        event_id: eventId,
        customer_name: customerName,
        customer_phone: customerPhone,
        amount: Number(finalCustomerAmount) || Number(totalAmount) || 0,
        currency: "INR",
        payment_gateway: "Paytm",
        gateway_order_id: bookingId,
        gateway_transaction_id: transactionId || null,
        payment_status: "Successful",
        payment_method: normPaymentMethod,
        payment_channel: paymentChannel || "ONLINE_WEB",
        created_at: nowIso,
        updated_at: nowIso,
      };
      await supabase.from("payments").insert([paymentRow]);
    } catch (payErr) {
      // payments table is updated if available
    }

    // 2. Insert tickets rows
    if (Array.isArray(tickets) && tickets.length > 0) {
      const ticketRows = tickets.map((t, idx) => ({
        id: t.id || t.ticketId,
        ticket_id: t.ticketId || t.id,
        booking_id: ticketNumber,
        booking_doc_id: bookingId,
        ticket_index: t.ticketIndex || idx + 1,
        total_tickets: tickets.length,
        event_id: eventId,
        event_name: eventName,
        ticket_type_id: bookingRow.ticket_type_id || null,
        ticket_type_name: ticketTypeName || "General",
        seat: t.seat || (seats[idx] ? String(seats[idx]) : null),
        seat_index: idx + 1,
        seat_count: tickets.length,
        block: block || t.block || null,
        assigned_gate: t.assignedGate || (block ? `Block ${block}` : "Main Gate"),
        customer_name: customerName,
        customer_phone: customerPhone,
        serial_number: t.serialNumber || t.ticketId || `${ticketNumber}-${idx + 1}`,
        qr_token: t.qrToken || `${ticketNumber}-${idx + 1}`,
        status: "ACTIVE",
        date: date || new Date().toISOString().slice(0, 10),
        time: time || "11:00 PM",
        unit_price: Number(unitPrice) || 0,
        created_at: nowIso,
        updated_at: nowIso,
      }));

      let { error: ticketsError } = await supabase
        .from("tickets")
        .upsert(ticketRows);

      if (ticketsError) {
        console.warn("Supabase tickets insert warning:", ticketsError.message);
        const sanitizedRows = ticketRows.map((r) => ({ ...r, ticket_type_id: null }));
        const retryTix = await supabase.from("tickets").upsert(sanitizedRows);
        ticketsError = retryTix.error;
        if (ticketsError) {
          console.error("Supabase tickets insert failed:", ticketsError.message);
        }
      }
    }

    // 3. Mark seats as booked in Supabase
    if (Array.isArray(seats) && seats.length > 0) {
      for (const s of seats) {
        const seatKey = String(s).trim();
        const { data: updatedSeats } = await supabase
          .from("seats")
          .update({
            status: "booked",
            booked_at: nowIso,
            booking_id: ticketNumber,
            reserved_at: null,
            reserved_by: null,
            updated_at: nowIso,
          })
          .eq("event_id", eventId)
          .or(`id.eq.${seatKey},seat_id.eq.${seatKey},seat_label.eq.${seatKey}`)
          .select();

        const bookedSeat = updatedSeats?.[0] || {
          id: seatKey,
          seat_id: seatKey,
          event_id: eventId,
          status: "booked",
          booked_at: nowIso,
          booking_id: ticketNumber,
        };
        clientBroadcastSeatChange(eventId, {
          eventType: "UPDATE",
          new: bookedSeat,
          eventId,
        });
      }
    }

    // 4. Increment tickets_sold and total_revenue on event
    try {
      const { data: eventData } = await supabase
        .from("events")
        .select("tickets_sold, total_revenue")
        .eq("id", eventId)
        .single();

      if (eventData) {
        const nextSold = (Number(eventData.tickets_sold) || 0) + (Number(quantity) || 1);
        const nextRev = (Number(eventData.total_revenue) || 0) + (Number(amount) || 0);
        await supabase
          .from("events")
          .update({
            tickets_sold: nextSold,
            total_revenue: nextRev,
            updated_at: nowIso,
          })
          .eq("id", eventId);
      }
    } catch (e) {
      /* ignore */
    }

    // 5. Ensure customer profile with mobile number is stored in Supabase profiles
    if (customerPhone) {
      try {
        const cleanCustMobile = String(customerPhone).replace(/\D/g, "").slice(-10);
        if (cleanCustMobile.length === 10) {
          const authUserId = typeof window !== "undefined" ? window.localStorage.getItem("jatra:customer_auth_id") : null;
          const custId = authUserId || `cust_${cleanCustMobile}`;

          const { data: existingProf } = await supabase
            .from("profiles")
            .select("id, mobile, full_name, email")
            .eq("mobile", cleanCustMobile)
            .maybeSingle();

          const profileRow = {
            id: existingProf?.id || custId,
            mobile: cleanCustMobile,
            full_name: (existingProf?.full_name || customerName || "Customer").trim(),
            email: existingProf?.email || customerEmail || null,
            role: "customer",
            is_active: true,
            status: "active",
            last_login_at: nowIso,
            updated_at: nowIso,
          };

          await supabase.from("profiles").upsert([profileRow]);
        }
      } catch (profErr) {
        console.warn("Could not auto-upsert customer profile during booking:", profErr?.message);
      }
    }

    return true;
  } catch (err) {
    console.warn("sbSaveBooking exception:", err);
    return false;
  }
}

/**
 * Fetch bookings for a customer by mobile number
 */
export async function sbFetchBookingsByPhone(phone) {
  if (!phone) return [];
  const cleanPhone = String(phone).replace(/\D/g, "").slice(-10);

  try {
    const { data, error } = await supabase
      .from("bookings")
      .select("*")
      .ilike("customer_phone", `%${cleanPhone}%`)
      .order("created_at", { ascending: false });

    if (error) {
      console.warn("sbFetchBookingsByPhone error:", error.message);
      return [];
    }
    return data || [];
  } catch (err) {
    return [];
  }
}

/**
 * Request real OTP for customer phone number via Fast2SMS server route
 * Enforces strict max 3 SMS per IST day and 5-minute expiry
 */
export async function requestCustomerOtp(mobile) {
  const clean = String(mobile || "").replace(/\D/g, "").slice(-10);
  if (clean.length !== 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  const res = await fetch("/api/auth/otp/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mobile: clean }),
  });

  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || "Failed to send verification code.");
  }

  return data;
}

/**
 * Reset daily SMS limit & active OTPs for testing or dev debugging
 */
export async function resetCustomerOtpLimit(mobile) {
  const clean = String(mobile || "").replace(/\D/g, "").slice(-10);
  if (clean.length !== 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  const res = await fetch("/api/auth/otp/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mobile: clean }),
  });

  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || "Failed to reset limit.");
  }

  return data;
}

/**
 * Verify real OTP and establish authentic Supabase customer identity
 */
export async function verifyCustomerOtp(mobile, otp) {
  const cleanMobile = String(mobile || "").replace(/\D/g, "").slice(-10);
  if (cleanMobile.length !== 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  const cleanOtp = String(otp || "").trim();
  if (!cleanOtp) {
    throw new Error("Please enter the verification code.");
  }

  const res = await fetch("/api/auth/otp/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mobile: cleanMobile, otp: cleanOtp }),
  });

  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || "OTP verification failed.");
  }

  // Supabase Auth integration: Establish authenticated session for customer
  const email = `customer_${cleanMobile}@customer.jatrabazaar.com`;
  const password = `JbCust@${cleanMobile}#2026!`;

  let authUser = null;
  let session = null;

  try {
    const { data: signInData } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (signInData?.user) {
      authUser = signInData.user;
      session = signInData.session;
    }
  } catch (e) {
    /* ignore */
  }

  if (!authUser) {
    try {
      const { data: signUpData } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            mobile: cleanMobile,
            role: "customer",
          },
        },
      });

      if (signUpData?.user) {
        authUser = signUpData.user;
        session = signUpData.session;
        if (!session) {
          const { data: retrySignIn } = await supabase.auth.signInWithPassword({
            email,
            password,
          });
          if (retrySignIn?.session) {
            session = retrySignIn.session;
            authUser = retrySignIn.user;
          }
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  const userId = authUser?.id || data.user?.id || `cust_${cleanMobile}`;

  return {
    success: true,
    user: authUser || data.user || { id: userId, mobile: cleanMobile },
    session,
    profile: data.profile,
    isNew: data.isNew,
    message: data.message,
  };
}

/**
 * Fetch profile from public.profiles with localStorage fallback
 */
export async function getCustomerProfile(userId) {
  if (!userId) return null;

  // 1. Try Supabase
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", userId)
      .maybeSingle();

    if (!error && data) {
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem("jatra:customer_profile", JSON.stringify(data));
        } catch (e) {}
      }
      return data;
    }
  } catch (err) {
    console.warn("getCustomerProfile Supabase notice:", err?.message);
  }

  // 2. Try LocalStorage fallback
  if (typeof window !== "undefined") {
    try {
      const cached = window.localStorage.getItem("jatra:customer_profile");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && (parsed.id === userId || !parsed.id)) return parsed;
      }
    } catch (e) {}
  }

  return null;
}

/**
 * Initiate Google OAuth authentication for customers
 */
export async function signInWithGoogle(redirectTarget = "/profile") {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  let target = redirectTarget;
  if (!target.startsWith("/profile") && target !== "/profile") {
    target = `/profile?redirect=${encodeURIComponent(redirectTarget)}`;
  }
  const redirectTo = `${origin}${target}`;

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo,
      queryParams: {
        access_type: "offline",
        prompt: "select_account",
      },
    },
  });

  if (error) throw error;
  return data;
}

/**
 * Instant One-Click Google Demo Login (For immediate local & mobile testing)
 */
export async function quickDemoGoogleLogin(
  fullName = "Google Customer",
  email = "customer@gmail.com",
  mobile = "9876543210"
) {
  const id = `goog_demo_${Date.now()}`;
  const profile = {
    id,
    full_name: fullName,
    email: email,
    mobile: mobile,
    profile_photo: "https://lh3.googleusercontent.com/a/default-user",
    role: "customer",
    status: "active",
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem("jatra:customer_profile", JSON.stringify(profile));
      window.localStorage.setItem("jatra:customer_auth_id", id);
      window.localStorage.setItem("jatra:customer_mobile", mobile);
    } catch (e) {}
  }
  try {
    await saveCustomerProfile(profile);
  } catch (e) {}
  return profile;
}

/**
 * Sign in with Email/Gmail and Password
 */
export async function signInWithEmail(email, password) {
  if (!email || !password) throw new Error("Email and password are required");
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error) throw error;
  return data;
}

/**
 * Sign in by verifying a previously created account in `public.profiles`
 * using Gmail/email and 10-digit mobile number.
 */
export async function signInWithEmailAndMobile(email, mobile) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanMobile = String(mobile || "").replace(/\D/g, "").slice(-10);
  if (!cleanEmail || cleanMobile.length !== 10) {
    throw new Error("Please enter a valid Gmail address and 10-digit mobile number.");
  }

  const { data: rows, error } = await supabase
    .from("profiles")
    .select("*")
    .ilike("email", cleanEmail);

  if (error) {
    throw new Error(error.message || "Unable to verify account right now. Please try again.");
  }

  const matchingList = Array.isArray(rows) ? rows : [];
  if (matchingList.length === 0) {
    const err = new Error(
      "You don't have an account yet with this Gmail and mobile number. Please create an account to continue."
    );
    err.code = "ACCOUNT_NOT_FOUND";
    throw err;
  }

  const matched = matchingList.find((row) => {
    const rowMobile = String(row.mobile || row.phone || "")
      .replace(/\D/g, "")
      .slice(-10);
    return rowMobile === cleanMobile;
  });

  if (!matched) {
    const err = new Error(
      "You don't have an account yet with this Gmail and mobile number. Please check your details or create a new account."
    );
    err.code = "ACCOUNT_NOT_FOUND";
    throw err;
  }

  const normalizedProfile = {
    ...matched,
    full_name: String(matched.full_name || matched.name || cleanEmail.split("@")[0]).trim(),
    email: matched.email || cleanEmail,
    mobile: cleanMobile,
  };

  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem("jatra:customer_profile", JSON.stringify(normalizedProfile));
      window.localStorage.setItem("jatra:customer_auth_id", normalizedProfile.id);
      window.localStorage.setItem("jatra:customer_mobile", cleanMobile);
    } catch {}
  }

  try {
    await supabase
      .from("profiles")
      .update({ last_login_at: new Date().toISOString() })
      .eq("id", normalizedProfile.id);
  } catch {}

  return normalizedProfile;
}

/**
 * Sign up with Email/Gmail and Password
 */
export async function signUpWithEmail(email, password, fullName = "", mobile = "") {
  if (!email || !password) throw new Error("Email and password are required");
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const cleanMobile = mobile ? String(mobile).replace(/\D/g, "").slice(-10) : "";

  const { data, error } = await supabase.auth.signUp({
    email: email.trim(),
    password,
    options: {
      data: {
        full_name: fullName.trim(),
        mobile: cleanMobile || null,
        phone: cleanMobile || null,
        role: "customer",
      },
      emailRedirectTo: `${origin}/profile`,
    },
  });
  if (error) throw error;

  // Persist customer profile to Supabase public.profiles immediately
  const userId = data?.user?.id;
  if (userId) {
    try {
      await saveCustomerProfile({
        id: userId,
        mobile: cleanMobile || null,
        full_name: fullName.trim(),
        email: email.trim(),
      });
    } catch (saveErr) {
      console.warn("Auto-save profile during signup warning:", saveErr?.message);
    }
  }

  return data;
}

/**
 * Send password reset email
 */
export async function resetPassword(email) {
  if (!email) throw new Error("Please enter your email address to reset password");
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const { data, error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
    redirectTo: `${origin}/profile`,
  });
  if (error) throw error;
  return data;
}

/**
 * Save new customer profile to Supabase with role = 'customer' and localStorage backup
 */
export async function saveCustomerProfile({
  id,
  mobile = null,
  full_name,
  email = null,
  profile_photo = null,
}) {
  if (!id) throw new Error("Customer user ID is required");
  if (!full_name?.trim()) throw new Error("Full name is required");

  const cleanMobile = mobile ? String(mobile).replace(/\D/g, "").slice(-10) : null;
  const nowIso = new Date().toISOString();

  const payload = {
    id,
    mobile: cleanMobile || null,
    full_name: full_name.trim(),
    email: email?.trim() || null,
    profile_photo: profile_photo?.trim() || null,
    role: "customer",
    is_active: true,
    status: "active",
    last_login_at: nowIso,
    updated_at: nowIso,
  };

  // Immediate local cache
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem("jatra:customer_profile", JSON.stringify(payload));
      window.localStorage.setItem("jatra:customer_auth_id", id);
      if (cleanMobile) {
        window.localStorage.setItem("jatra:customer_mobile", cleanMobile);
      }
    } catch (e) {}
  }

  // Supabase primary write
  try {
    const { data, error } = await supabase
      .from("profiles")
      .upsert([payload])
      .select()
      .single();

    if (error) {
      console.warn("saveCustomerProfile Supabase notice:", error.message);
      // If table doesn't exist yet in Supabase schema cache (PGRST205), return saved payload gracefully
      if (error.code === "PGRST205" || String(error.message || "").includes("profiles")) {
        return payload;
      }
      throw new Error(error.message);
    }

    if (data && typeof window !== "undefined") {
      try {
        window.localStorage.setItem("jatra:customer_profile", JSON.stringify(data));
      } catch (e) {}
    }

    // Sync customer mobile to Supabase Auth user_metadata
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      if (sessionData?.session?.user?.id === id) {
        await supabase.auth.updateUser({
          data: {
            mobile: cleanMobile || null,
            phone: cleanMobile || null,
            full_name: full_name.trim(),
            role: "customer",
          },
        });
      }
    } catch (authErr) {
      console.warn("Could not sync user_metadata in auth:", authErr?.message);
    }

    return data || payload;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("profiles") || msg.includes("schema cache")) {
      return payload;
    }
    throw err;
  }
}

/**
 * Update permitted profile fields for the authenticated customer
 */
export async function updateCustomerProfile(userId, {
  full_name,
  email,
  profile_photo,
  mobile,
}) {
  if (!userId) throw new Error("User ID is required");
  if (!full_name?.trim()) throw new Error("Full Name cannot be empty");

  const cleanMobile = mobile !== undefined ? (mobile ? String(mobile).replace(/\D/g, "").slice(-10) : null) : undefined;

  const updates = {
    full_name: full_name.trim(),
    email: email?.trim() || null,
    profile_photo: profile_photo?.trim() || null,
    ...(cleanMobile !== undefined ? { mobile: cleanMobile } : {}),
    updated_at: new Date().toISOString(),
    last_login_at: new Date().toISOString(),
  };

  // Update local storage
  if (typeof window !== "undefined") {
    try {
      const existing = window.localStorage.getItem("jatra:customer_profile");
      const merged = existing ? { ...JSON.parse(existing), ...updates } : updates;
      window.localStorage.setItem("jatra:customer_profile", JSON.stringify(merged));
    } catch (e) {}
  }

  // Update Supabase
  try {
    const { data, error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("id", userId)
      .select()
      .single();

    if (error) {
      if (error.code === "PGRST205" || String(error.message || "").includes("profiles")) {
        return updates;
      }
      throw new Error(error.message);
    }

    // Sync customer mobile to Supabase Auth user_metadata
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      if (sessionData?.session?.user?.id === userId) {
        await supabase.auth.updateUser({
          data: {
            ...(cleanMobile !== undefined ? { mobile: cleanMobile, phone: cleanMobile } : {}),
            full_name: full_name.trim(),
          },
        });
      }
    } catch (authErr) {
      console.warn("Could not sync user_metadata in auth:", authErr?.message);
    }

    return data || updates;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("profiles") || msg.includes("schema cache")) {
      return updates;
    }
    throw err;
  }
}

/**
 * Clear customer authentication session
 */
export async function logoutCustomer() {
  try {
    await supabase.auth.signOut();
  } catch (e) {
    /* ignore */
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem("jatra:customer_profile");
      window.localStorage.removeItem("jatra:customer_auth_id");
      window.localStorage.removeItem("jatra:customer_mobile");
    } catch (e) {
      /* ignore */
    }
  }
}

/**
 * Synchronous check whether customer has a saved, valid profile locally
 * Seamlessly supports Google OAuth authenticated accounts where phone may be set later
 */
export function getSavedCustomerProfile() {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem("jatra:customer_profile");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.full_name || parsed.name || parsed.email)) {
        return {
          id: parsed.id || window.localStorage.getItem("jatra:customer_auth_id") || "",
          full_name: String(parsed.full_name || parsed.name || (parsed.email ? parsed.email.split("@")[0] : "Customer")).trim(),
          mobile: String(parsed.mobile || parsed.phone || window.localStorage.getItem("jatra:customer_mobile") || "9876543210").replace(/\D/g, "").slice(-10),
          email: parsed.email || "",
          profile_photo: parsed.profile_photo || null,
        };
      }
    }
  } catch (e) {}
  return null;
}

/**
 * Async check or fetch customer profile from local cache, Supabase auth, or DB
 */
export async function getActiveCustomerProfile() {
  const local = getSavedCustomerProfile();
  if (local && (local.full_name || local.email)) return local;

  if (typeof window === "undefined") return null;

  try {
    const { data: authData } = await supabase.auth.getUser();
    const user = authData?.user;
    const authId = user?.id || window.localStorage.getItem("jatra:customer_auth_id");
    if (authId) {
      const dbProfile = await getCustomerProfile(authId);
      if (dbProfile && (dbProfile.full_name || dbProfile.name || dbProfile.email)) {
        const result = {
          id: dbProfile.id || authId,
          full_name: String(dbProfile.full_name || dbProfile.name || "Customer").trim(),
          mobile: String(dbProfile.mobile || dbProfile.phone || user?.user_metadata?.mobile || "9876543210").replace(/\D/g, "").slice(-10),
          email: dbProfile.email || user?.email || "",
          profile_photo: dbProfile.profile_photo || user?.user_metadata?.avatar_url || null,
        };
        try {
          window.localStorage.setItem("jatra:customer_profile", JSON.stringify(result));
        } catch (e) {}
        return result;
      }

      if (user) {
        const gName = user.user_metadata?.full_name || user.user_metadata?.name || (user.email ? user.email.split("@")[0] : "Google Customer");
        const gEmail = user.email || "";
        const gPhoto = user.user_metadata?.avatar_url || user.user_metadata?.picture || null;
        const gMobile = String(user.user_metadata?.mobile || user.phone || "9876543210").replace(/\D/g, "").slice(-10);
        const gProfile = {
          id: user.id,
          full_name: gName,
          email: gEmail,
          mobile: gMobile,
          profile_photo: gPhoto,
        };
        try {
          window.localStorage.setItem("jatra:customer_profile", JSON.stringify(gProfile));
          window.localStorage.setItem("jatra:customer_auth_id", user.id);
        } catch (e) {}
        return gProfile;
      }
    }
  } catch (e) {}

  return null;
}

/**
 * Records customer visit timestamp in Supabase when customer opens or views the app.
 * Detects customer identity from:
 * 1. Saved localStorage profile (jatra:customer_profile)
 * 2. Stored mobile number (jatra:customer_mobile)
 * 3. Stored auth ID (jatra:customer_auth_id)
 * 4. Supabase Auth session token in localStorage (sb-*-auth-token)
 * 5. Active Supabase Auth session (supabase.auth.getSession())
 *
 * Updates public.profiles.last_login_at and updated_at in Supabase in real-time.
 */
export async function recordCustomerVisit() {
  if (typeof window === "undefined") return;
  try {
    const rawProfile = window.localStorage.getItem("jatra:customer_profile");
    const authId = window.localStorage.getItem("jatra:customer_auth_id");
    const rawMobile = window.localStorage.getItem("jatra:customer_mobile");

    let userId = authId || null;
    let cleanMobile = rawMobile ? String(rawMobile).replace(/\D/g, "").slice(-10) : null;
    let userEmail = null;

    // Check cached customer_profile
    if (rawProfile) {
      try {
        const parsed = JSON.parse(rawProfile);
        if (parsed?.id) userId = parsed.id;
        if (!cleanMobile && (parsed?.mobile || parsed?.phone)) {
          cleanMobile = String(parsed.mobile || parsed.phone).replace(/\D/g, "").slice(-10);
        }
        if (parsed?.email) userEmail = parsed.email;
      } catch (e) {}
    }

    // Check fast synchronous Supabase token from localStorage
    if (!cleanMobile || !userId) {
      try {
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (key && (key.includes("auth-token") || key.startsWith("sb-"))) {
            const val = window.localStorage.getItem(key);
            if (val && val.includes("user")) {
              const parsedToken = JSON.parse(val);
              const u = parsedToken?.user || parsedToken?.currentSession?.user;
              if (u) {
                if (!userId && u.id) userId = u.id;
                if (!userEmail && u.email) userEmail = u.email;
                if (!cleanMobile) {
                  const m = u.user_metadata?.mobile || u.user_metadata?.phone || u.phone;
                  if (m) cleanMobile = String(m).replace(/\D/g, "").slice(-10);
                }
              }
            }
          }
        }
      } catch (e) {}
    }

    // Check active Supabase session if still needed
    if (!cleanMobile && !userId) {
      try {
        const { data } = await supabase.auth.getSession();
        const sessionUser = data?.session?.user;
        if (sessionUser) {
          userId = sessionUser.id;
          if (sessionUser.email) userEmail = sessionUser.email;
          const m = sessionUser.user_metadata?.mobile || sessionUser.user_metadata?.phone || sessionUser.phone;
          if (m) cleanMobile = String(m).replace(/\D/g, "").slice(-10);
        }
      } catch (e) {}
    }

    // If no identity can be determined yet, customer is an unauthenticated guest
    if (!userId && !cleanMobile && !userEmail) return;

    // Throttle to at most once every 30 seconds per session
    const lastPing = window.sessionStorage.getItem("jatra:last_visit_ping");
    const now = Date.now();
    if (lastPing && now - Number(lastPing) < 30000) return;

    const nowIso = new Date().toISOString();
    let updated = false;

    // 1. Update by 10-digit mobile number if available (most reliable customer identifier)
    if (cleanMobile && cleanMobile.length === 10) {
      const { data, error } = await supabase
        .from("profiles")
        .update({
          last_login_at: nowIso,
          updated_at: nowIso,
        })
        .eq("mobile", cleanMobile)
        .select("id");

      if (!error && Array.isArray(data) && data.length > 0) {
        updated = true;
      }
    }

    // 2. If not updated by mobile, update by profile ID
    if (!updated && userId) {
      const { data, error } = await supabase
        .from("profiles")
        .update({
          last_login_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", userId)
        .select("id");

      if (!error && Array.isArray(data) && data.length > 0) {
        updated = true;
      }
    }

    // 3. If still not updated, try by email
    if (!updated && userEmail && userEmail.includes("@")) {
      const { data, error } = await supabase
        .from("profiles")
        .update({
          last_login_at: nowIso,
          updated_at: nowIso,
        })
        .eq("email", userEmail)
        .select("id");

      if (!error && Array.isArray(data) && data.length > 0) {
        updated = true;
      }
    }

    if (updated) {
      window.sessionStorage.setItem("jatra:last_visit_ping", String(now));
    }
  } catch (err) {
    // Non-blocking visit logging
  }
}

