"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import Header from "../components/Header";
import BannerImage from "../components/BannerImage";
import PlayDateCard from "../components/PlayDateCard";
import { subscribeEvents, getEventExpiryInfo } from "../../lib/events";

const TABS = [
  { key: "today", label: "Today's" },
  { key: "upcoming", label: "Upcoming" },
  { key: "past", label: "Past" },
];

const fallbackShows = [
  {
    key: "1",
    name: "ADIM OWAR JARPA OPERA",
    partyName: "Adim Opera Group",
    month: "Sept",
    day: "14",
    year: "2026",
    location: "Bahanada, Khunta, Mayurbhanj",
    banner: "https://ik.imagekit.io/kherwalbazaar/MANDAWA/JARPA%202026.jpg?updatedAt=1789577829940",
    time: "10:00 PM",
    type: "today",
  },
  {
    key: "2",
    name: "RAMRAJ GAYAN MOHAL",
    partyName: "Ramraj Opera",
    month: "Oct",
    day: "23",
    year: "2026",
    location: "Bahanada, Khunta, Mayurbhanj",
    banner: "https://raw.githubusercontent.com/kherwalbazaar/Jatra-bazaar-assest/refs/heads/main/ramaraja.jpeg",
    time: "10:00 PM",
    type: "upcoming",
  },
  {
    key: "3",
    name: "PELA DADA - Ele Ele Ginj Bujhaw",
    partyName: "Adim Owat Jarpa Opera",
    month: "Aug",
    day: "15",
    year: "2026",
    location: "Suliapada, Mayurbhanj",
    banner: "/pela-dada.png",
    time: "10:00 PM",
    type: "past",
  },
];

export default function TodaysShowPage() {
  const [tab, setTab] = useState("today");
  const [liveShows, setLiveShows] = useState([]);

  useEffect(() => {
    try {
      const unsub = subscribeEvents((list) => {
        if (Array.isArray(list) && list.length > 0) {
          const todayDate = new Date();
          todayDate.setHours(0, 0, 0, 0);
          const tomorrowDate = new Date(todayDate);
          tomorrowDate.setDate(tomorrowDate.getDate() + 1);

          const mapped = list.map((ev) => {
            const evDate = new Date(`${ev.month || "OCT"} ${ev.day || "22"}, ${ev.year || "2026"}`);
            evDate.setHours(0, 0, 0, 0);

            let evType = "upcoming";
            if (!isNaN(evDate.getTime())) {
              if (evDate.getTime() === todayDate.getTime()) evType = "today";
              else if (evDate < todayDate) evType = "past";
            }

            return {
              key: ev.key || ev.id,
              name: ev.organizationName || ev.committeeName || ev.name || ev.eventTitle || "Jatra Show",
              partyName: ev.partyName || "Adim Opera Group",
              organizationName: ev.organizationName || ev.committeeName || "",
              month: ev.month || "OCT",
              day: ev.day || "22",
              year: ev.year || "2026",
              location: ev.committeeLocation || ev.location || "Mayurbhanj, Odisha",
              banner: ev.banner || (ev.banners && ev.banners[0]) || "https://ik.imagekit.io/kherwalbazaar/MANDAWA/JARPA%202026.jpg?updatedAt=1789577829940",
              time: ev.time || ev.startTime || "10:00 PM",
              type: evType,
            };
          });
          setLiveShows(mapped);
        }
      });
      return () => unsub();
    } catch (e) {
      /* ignore */
    }
  }, []);

  const shows = liveShows.length > 0 ? liveShows : fallbackShows;
  const filteredShows = shows.filter((s) => !getEventExpiryInfo(s).isExpired && s.type === tab);

  return (
    <div className="bg-slate-900 min-h-screen text-slate-800 antialiased selection:bg-rose-500 selection:text-white">
      <div className="bg-[#f8faff] min-h-screen relative pb-6 shadow-2xl flex flex-col overflow-hidden">
        {/* Header with back button */}
        <div className="bg-[#12193b] text-white px-4 py-3 flex items-center gap-3">
          <Link href="/" className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center">
            <i className="fa-solid fa-arrow-left text-xs" />
          </Link>
          <h2 className="text-lg font-black font-brand">Todays Show</h2>
        </div>

        <p className="px-4 text-xs text-slate-500 font-medium pt-2">All jatra shows today</p>

        {/* Tabs */}
        <div className="px-4 py-3">
          <div className="relative flex items-center bg-slate-200/80 p-1 rounded-2xl text-xs font-bold select-none">
            {/* Smooth sliding background pill */}
            <div
              className="absolute top-1 bottom-1 rounded-xl bg-[#12193b] shadow-md transition-transform duration-300 ease-[cubic-bezier(0.25,1,0.5,1)] pointer-events-none"
              style={{
                width: `calc((100% - 8px) / 3)`,
                left: "4px",
                transform: `translateX(${Math.max(0, TABS.findIndex((t) => t.key === tab)) * 100}%)`,
              }}
            />

            {TABS.map((t) => {
              const isActive = tab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setTab(t.key)}
                  className={`relative z-10 flex-1 py-2 rounded-xl text-center font-bold text-xs transition-colors duration-200 cursor-pointer ${
                    isActive
                      ? "text-white"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Shows Grid */}
        <div className="px-4 flex-1">
          {filteredShows.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16 gap-3">
              <i className="fa-regular fa-calendar-xmark text-4xl text-slate-300" />
              <p className="text-sm text-slate-400 font-medium">No {tab} shows</p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            {filteredShows.map((show) => {
              const expiryInfo = getEventExpiryInfo(show);
              return (
                <Link key={show.key} href={`/todays-show/${show.key}`} className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden flex flex-col active:scale-95 transition-transform">
                  <div className="relative w-full bg-slate-100">
                    <PlayDateCard month={show.month} day={show.day || show.dayOfMonth} size="sm" />
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <BannerImage
                      src={show.banner}
                      alt={show.name}
                      className="w-full h-auto block bg-slate-100"
                    />
                  </div>
                  <div className="p-2 flex-1 flex flex-col">
                    <h4 className="text-[10px] font-black text-slate-900 font-brand truncate leading-tight">{show.name}</h4>
                    <div className="flex items-center gap-1 text-[9px] text-slate-600 font-semibold mt-0.5">
                      <i className="fa-solid fa-users text-indigo-500 text-[7px]" />
                      <span className="truncate">{show.partyName}</span>
                    </div>
                    <div className="flex items-center gap-1 text-[9px] text-slate-600 font-semibold mt-0.5">
                      <i className="fa-solid fa-location-dot text-rose-500 text-[7px]" />
                      <span className="truncate">{show.location}</span>
                    </div>
                    <div className="flex items-center justify-between gap-1 text-[9px] mt-1">
                      <div className="flex items-center gap-1 min-w-0">
                        <i className="fa-regular fa-calendar text-emerald-600 text-[7px] flex-shrink-0" />
                        <span className="bg-emerald-100 text-emerald-800 font-bold px-1.5 py-0.5 rounded text-[8px] border border-emerald-200/80 whitespace-nowrap">
                          {show.day} {show.month} {show.year}
                        </span>
                      </div>
                      {expiryInfo.isExpired && (
                        <span className="bg-rose-600 text-white font-black text-[8px] px-1.5 py-0.5 rounded shadow-xs uppercase tracking-wider flex items-center gap-0.5 flex-shrink-0">
                          <i className="fa-solid fa-ban text-[6.5px]" />
                          Expired
                        </span>
                      )}
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
