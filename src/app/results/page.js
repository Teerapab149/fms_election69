"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { baseFamilyOf } from "../../components/v2/families"; // v2 templates fall back to their base family's pages
import { resolveTemplatePage, familyFor } from "../../components/v2/resolve";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import Navbar from "../../components/Navbar";
import ThemedLoadingScreen from "../../components/ThemedLoadingScreen";
import ResultCard from "../../components/ResultCard";
import ResultsStatsBar from "../../components/ResultsStatsBar";
import ResultsDemographics from "../../components/ResultsDemographics";
import SiteFooter from "../../components/SiteFooter";
import CertifiedBanner from "../../components/CertifiedBanner";
import PageThemeOverrides from "../../components/PageThemeOverrides";
import GumroadResults from "../../components/vote/GumroadResults";
import StudioDarkResults from "../../components/vote/StudioDarkResults";
import VerdureResults from "../../components/vote/VerdureResults";
import FmsOfficialResults from "../../components/vote/FmsOfficialResults";
import BlossomResults from "../../components/vote/BlossomResults";
import ReceiptResults from "../../components/vote/ReceiptResults";
import { resolveElectionDates } from "../../utils/electionConfig";
import { resolveVerdict } from "../../utils/electionVerdict";
import { getPath } from "../../utils/basePath";
import { fetchVoteStatus } from "../../hooks/useVoteStatus";
import { resultsPollDelay, resultsRetryDelay } from "../../lib/election/resultsPolling.mjs";

import { useOnPrimary } from "../../utils/onPrimary";
import { Trophy, Activity, Megaphone, Calendar, Clock, Loader2, Lock, ArrowRight, Home } from "lucide-react";
import { useGlobalConfig } from '../../contexts/GlobalConfigContext';
import { normalizeFormUrl } from '../../lib/forms/formUrl.mjs';

export default function ResultsPage() {
  const router = useRouter();
  const onPrimary = useOnPrimary();
  const { data: session, status } = useSession();
  const globalConfig = useGlobalConfig();
  // dates-to-admin: resolve effective election dates (admin-set in globalConfig, else
  // electionConfig.js defaults). Shadows the old static import so existing refs work.
  const ELECTION_CONFIG = useMemo(
    () => resolveElectionDates(globalConfig),
    [globalConfig?.campaignStartAt, globalConfig?.electionStartAt, globalConfig?.electionEndAt]
  );

  // ✅ 1. State สำหรับระบบความปลอดภัย (Logic ที่เพิ่มเข้ามา)
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [showAccessModal, setShowAccessModal] = useState(false);
  const [modalType, setModalType] = useState(""); // "VOTE" หรือ "FORM"

  const [candidates, setCandidates] = useState([]);
  const [totalVotes, setTotalVotes] = useState(0);
  const [demographics, setDemographics] = useState({
    totalEligible: 0,
    byMajor: [],
    byYear: [],
    byGender: []
  });
  const [loading, setLoading] = useState(true);

  const [serverStatus, setServerStatus] = useState("WAITING");
  const [campaignDate, setCampaignDate] = useState(null);

  const [currentTime, setCurrentTime] = useState(new Date());
  const [mounted, setMounted] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [isRevealed, setIsRevealed] = useState(false); // ✅ สถานะบังคับเปิดเผยข้อมูล
  const [certified, setCertified] = useState(null);    // { by, at } เมื่อเจ้าหน้าที่รับรองผลแล้ว
  // "status|isRevealed" from the last good /api/results, null until the first.
  // The access check re-runs when it changes (a box closing or a reveal while
  // the tab sits open); the ref remembers the key that check last saw.
  const [gateKey, setGateKey] = useState(null);
  const gateKeySeen = useRef(null);

  // Active template — drives the per-page LAYOUT dispatch (gumroad has its own).
  const [activeTemplateId, setActiveTemplateId] = useState('classic');
  // the raw id picks a v2 family's own results page; the base family drives the rest
  const [rawTemplateId, setRawTemplateId] = useState('classic');
  const V2Results = resolveTemplatePage(rawTemplateId, 'results');
  const [templateReady, setTemplateReady] = useState(false);
  useEffect(() => {
    fetch(getPath('/api/admin/page-layout'))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.activeTemplateId) { setRawTemplateId(d.activeTemplateId); setActiveTemplateId(baseFamilyOf(d.activeTemplateId)); } })
      .catch(() => {})
      .finally(() => setTemplateReady(true));
  }, []);
  // a v2 page owns the screen: every v1 family flag below is off when it exists
  const fam = familyFor(activeTemplateId, V2Results);
  const isGumroad = fam?.startsWith('gumroad');
  const isStudio = fam?.startsWith('studio-dark');
  const isVerdure = fam?.startsWith('verdure');
  const isBlossom = fam?.startsWith('blossom');
  const isReceipt = fam?.startsWith('receipt');
  const isFmsOfficial = fam?.startsWith('fms-official');
  // families that bring their own chrome (no classic navbar, grid or footer)
  const ownChrome = !!V2Results || isGumroad || isStudio || isVerdure || isBlossom || isReceipt || isFmsOfficial;

  // Single source of truth for who won — CLAUDE.md "การตัดสินผลเลือกตั้ง":
  // ห้ามคำนวณผู้ชนะเองในไฟล์ธีม ResultCard used to derive isWinner from
  // rank===1 alone, which crowned the lowest-numbered party on a tie, party
  // #1 when every score was 0, and (on a single-party ballot) the party
  // itself even when "ไม่รับรอง" had more votes. resolveVerdict() is the
  // only place that pool/tie/no-votes logic lives now (2026-09-25, QA sweep).
  const verdict = useMemo(
    () => resolveVerdict(candidates, { revealed: isRevealed }),
    [candidates, isRevealed]
  );

  // ==========================================
  // 🔒 1. SECURITY & ACCESS CHECK (แก้ไข Logic ตามโจทย์)
  // ==========================================
  useEffect(() => {
    // A newer run supersedes this one (the gate re-runs on session and server
    // changes); a slower older run must not land its verdict on top.
    let stale = false;
    const checkAccess = async () => {
      try {
        // Browser clock: used only for the campaign-window checks below.
        const now = new Date();

        // Re-running because the server's picture changed: skip the shared 15 s
        // cache, or the check would read the mode from before the change. The
        // key counts as seen only once a run that was not superseded read it.
        const force = gateKeySeen.current !== null && gateKey !== null && gateKey !== gateKeySeen.current;

        // 1.1 เช็คสถานะระบบ (Global Config) ก่อนเสมอ (ไม่ต้อง Login ก็เช็คได้)
        // Shared cached fetch (no-store under the hood — replaces the ?t= cache-bust).
        const statusData = await fetchVoteStatus({ force });
        if (stale) return;
        if (gateKey !== null) gateKeySeen.current = gateKey;

        const isSystemClosed = statusData.systemMode === "PAUSE";
        const isManualEnd = statusData.systemMode === "ENDED";
        const isRevealed = statusData.showResult === true;
        // "Has the box closed?" is the SERVER's verdict (check-status, one ladder
        // in lib/election/systemStatus.mjs), not the browser clock (T7). Changes
        // from the clock version, accepted: MANUAL_OPEN past the scheduled end
        // is gated like open voting; PAUSE past the end shows MAINTENANCE; a
        // student whose device clock is wrong no longer gets a different gate.
        const isEnded = statusData.electionStatus === "ENDED";

        // ⚡️ NEW SYSTEM MODES logic:
        if (isManualEnd || isEnded || isRevealed) {
          setIsAuthorized(true);
          setShowAccessModal(false);
          setLoading(false);
          return;
        }

        // If system is strictly PAUSED
        if (isSystemClosed) {
          setModalType("MAINTENANCE");
          setShowAccessModal(true);
          setLoading(false);
          return;
        }

        // 1.2 ถ้าต้องล็อก (ระบบเปิด + ยังไม่เปิดเผย) -> บังคับ Login

        // ✅ EXCEPTION: ช่วงหาเสียง (Campaign Period) -> ให้คนทั่วไปดูหน้านี้ได้ (เพื่อดูรายชื่อผู้สมัคร)
        // แต่ API จะไม่ส่งคะแนนมาให้ (ดูได้แค่ชื่อ รูป นโยบาย)
        const isOngoing = statusData.electionStatus === "ONGOING";
        if (now >= ELECTION_CONFIG.CAMPAIGN_START && now < ELECTION_CONFIG.ELECTION_START && !isSystemClosed && !isOngoing) {
          setIsAuthorized(true);
          setShowAccessModal(false);
          setLoading(false);
          return;
        }

        if (status === "loading") return;

        if (status === "unauthenticated") {
          router.replace("/login");
          return;
        }

        // 1.3 ถ้า Login แล้ว -> เช็คสถานะส่วนตัว (Vote/Form)
        if (status === "authenticated" && session) {

          // ✅ EXCEPTION: ถ้าเป็นช่วงหาเสียง หรือยังไม่เริ่มเลือกตั้ง -> ปล่อยผ่านเลย (ไม่ต้องเช็คโหวต)
          // 🔥 FIX: ถ้าโหมดเป็น "ONGOING" (Manual Open) ต้องไม่ปล่อยผ่าน ต้องเช็คเหมือนตอนเลือกตั้งปกติ
          if (now < ELECTION_CONFIG.ELECTION_START && !isOngoing) {
            setIsAuthorized(true);
            setShowAccessModal(false);
            setLoading(false);
            return;
          }

          // เช็คสถานะส่วนตัว — same endpoint; the shared cache makes this free
          // (the server reads isVoted from the verified session, not a param).
          const userData = await fetchVoteStatus();
          if (stale) return;

          // ถ้ายังไม่โหวต -> ห้ามเข้า (ต้องไปโหวตก่อน)
          if (!userData.isVoted) {
            setModalType("VOTE");
            setShowAccessModal(true);
            setIsAuthorized(false);
            setLoading(false); // Ensure loading is off
            return
          };

          // No form this year → nothing to complete, so the form step can't gate.
          // Same "has a form" test as success/page.js (hasForm + its unlock).
          // Derived per request, read-only: nothing is written for anyone.
          const hasForm = normalizeFormUrl(statusData.googleFormUrl) !== null;
          if (hasForm) {
            // The server reads the voter from the session — no studentId param.
            const resForm = await fetch(getPath("/api/check-form"), { cache: "no-store" });
            if (!resForm.ok) throw new Error("Failed to fetch form status");
            const formData = await resForm.json();
            if (stale) return;

            if (!formData.isFormCompleted) {
              setModalType("FORM");
              setShowAccessModal(true);
              setIsAuthorized(false);
              setLoading(false); // Ensure loading is off
              return
            };
          }

          setIsAuthorized(true);
          setShowAccessModal(false);
          setLoading(false);
        }
      } catch (error) {
        console.error("Check Access Error:", error);
        // Fallback: Stop loading, maybe deny access slightly gracefully or just show empty
        if (!stale) setLoading(false);
        // Optional: Show alert or keeping unauthorized state
      }
    };

    checkAccess();
    return () => { stale = true; };
  }, [status, session, router, gateKey]);

  // ==========================================
  // 📥 2. DATA FETCHING (คงเดิม)
  // ==========================================
  useEffect(() => {
    setMounted(true);
    const checkMobile = () => setIsMobile(window.innerWidth < 1024);
    checkMobile();
    window.addEventListener('resize', checkMobile);

    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('resize', checkMobile);
    };
  }, []);

  // Returns the body it applied, or null when it applied nothing. A failed or
  // odd response (a 403 from the route's catch, a 500, an HTML error page)
  // changes NO state: one bad poll must not flip every open tab back to
  // "awaiting results" after a reveal. The last good picture stays on screen.
  const fetchResults = async () => {
    try {
      const res = await fetch(getPath("/api/results"));
      if (!res.ok) return null;
      const data = await res.json();
      if (typeof data?.status !== "string") return null;

      setGateKey(`${data.status}|${!!data.isRevealed}`);
      if (data.status) setServerStatus(data.status);
      if (data.campaignDate) setCampaignDate(new Date(data.campaignDate));

      // ✅ Fix: Always update boolean state (even if false)
      setIsRevealed(!!data.isRevealed);
      setCertified(data.certified || null);

      if (typeof data.totalVotes !== 'undefined') {
        setTotalVotes(data.totalVotes);
      } else if (data.candidates) {
        // Fallback: Calculate total votes as Sum of all candidates
        const sumOfScores = data.candidates.reduce((acc, curr) => acc + curr.score, 0);
        setTotalVotes(sumOfScores);
      }

      if (data.candidates) {
        let rawCandidates = data.candidates;

        // ----------------------------------------------------
        // 1️⃣ กรอง (Filter) "ไม่รับรอง" ออก ถ้ามีผู้สมัครแข่งขันกันหลายคน
        // ----------------------------------------------------
        const totalParties = rawCandidates.filter(c => parseInt(c.number) > 0).length;
        if (totalParties > 1) {
          // ถ้ามีพรรคมากกว่า 1 พรรค ให้ลบ "ไม่รับรอง (เบอร์ -1)" ทิ้งไปเลย
          // เหลือแค่ "งดออกเสียง (เบอร์ 0)"
          rawCandidates = rawCandidates.filter(c => parseInt(c.number) !== -1);
        }

        // ----------------------------------------------------
        // 2️⃣ จัดลำดับ (Sorting) ตามสถานะความต้องการ
        // ----------------------------------------------------
        const sorted = rawCandidates.sort((a, b) => {
          // A. ถ้าจบแล้ว หรือสั่งโชว์ผล -> ให้เรียงตาม "คะแนน" เป็นหลัก (มากไปน้อย)
          if (data.status === "ENDED" || data.isRevealed) {
            const scoreDiff = b.score - a.score;
            if (scoreDiff !== 0) return scoreDiff;
          }

          // B. ถ้าเป็นช่วงรอ/ยังไม่โชว์คะแนน หรือคะแนนเท่ากัน -> เรียงตามลำดับ "บัตรเลือกตั้ง"
          const numA = parseInt(a.number);
          const numB = parseInt(b.number);

          // - เอาพรรค (เบอร์ > 0) ขึ้นก่อนกลุ่มพิเศษ (0, -1)
          const isPartyA = numA > 0;
          const isPartyB = numB > 0;
          if (isPartyA && !isPartyB) return -1;
          if (!isPartyA && isPartyB) return 1;

          // - ถ้าในกลุ่มพรรคด้วยกัน: เรียงเบอร์ 1, 2, 3
          if (isPartyA) return numA - numB;

          // - ถ้าในกลุ่มพิเศษ: เอา 0 (งดออกเสียง) ขึ้นก่อน -1 (ไม่รับรอง)
          return numB - numA;
        });

        setCandidates(sorted);
      }

      if (data.stats) {
        const allowedYears = ['ปี 1', 'ปี 2', 'ปี 3', 'ปี 4'];
        const sortedByYear = data.stats.byYear
          ? data.stats.byYear
            .filter(item => allowedYears.includes(item.name.trim()))
            .sort((a, b) => allowedYears.indexOf(a.name.trim()) - allowedYears.indexOf(b.name.trim()))
          : [];

        // The site is Thai first: show ชาย / หญิง (the API already sends these),
        // and fold any stray M / F / male / female into them.
        const genderMap = {
          'm': 'ชาย',
          'f': 'หญิง',
          'ชาย': 'ชาย',
          'หญิง': 'หญิง',
          'male': 'ชาย',
          'female': 'หญิง'
        };

        const processedGender = data.stats.byGender ? data.stats.byGender.map(g => ({
          ...g,
          name: genderMap[String(g.name).toLowerCase()] || g.name
        })) : [];

        const genderOrder = ['ชาย', 'หญิง'];
        const sortedByGender = processedGender.sort((a, b) => {
          const indexA = genderOrder.indexOf(a.name);
          const indexB = genderOrder.indexOf(b.name);
          const valA = indexA === -1 ? 999 : indexA;
          const valB = indexB === -1 ? 999 : indexB;
          return valA - valB;
        });

        setDemographics({
          ...data.stats,
          byYear: sortedByYear,
          byGender: sortedByGender
        });
      }
      return data;
    } catch (err) {
      console.error("Error fetching data:", err);
      return null;
    }
  };

  // Poll on what the SERVER last said (resultsPollDelay), not the student's
  // clock: the old loop ran every 3 s only while the browser clock was before
  // ELECTION_END and then stopped, so a tab open at closing time never saw the
  // committee press ประกาศผล. One chain per mount: a timeout is scheduled only
  // after the previous fetch settles, a hidden tab schedules nothing, and a tab
  // coming back fetches at once unless a fetch is already out. A failed fetch
  // keeps the last good fields and retries with capped backoff (resultsRetryDelay).
  useEffect(() => {
    let cancelled = false;
    let timer = null;
    let inFlight = false;
    let last = {}; // { status, isRevealed, certified } from the last good body
    let failures = 0; // consecutive failed fetches → capped backoff (resultsRetryDelay)

    const clear = () => { clearTimeout(timer); timer = null; };
    const schedule = () => {
      clear();
      if (cancelled || document.visibilityState === "hidden") return;
      timer = setTimeout(tick, failures > 0 ? resultsRetryDelay(last, failures) : resultsPollDelay(last));
    };
    const tick = async () => {
      timer = null;
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const data = await fetchResults();
        if (data) { last = { status: data.status, isRevealed: data.isRevealed, certified: data.certified }; failures = 0; }
        else failures += 1;
      } finally {
        inFlight = false;
      }
      schedule();
    };
    const onVisibility = () => {
      clear();
      if (document.visibilityState !== "hidden" && !inFlight) tick();
    };

    document.addEventListener("visibilitychange", onVisibility);
    tick();
    return () => {
      cancelled = true;
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // [] on purpose: fetchResults only calls state setters, which React keeps
    // stable, so the first render's copy stays correct for the life of the page.
  }, []);

  // ==========================================
  // 🕒 3. TIME CONFIGURATION (คงเดิม)
  // ==========================================
  const { ELECTION_START, ELECTION_END } = ELECTION_CONFIG;
  const now = currentTime;
  let electionStatus = "WAITING";
  let targetDate = ELECTION_START;

  if (now < ELECTION_START) {
    electionStatus = "WAITING";
    targetDate = ELECTION_START;
  } else if (now >= ELECTION_START && now < ELECTION_END) {
    electionStatus = "ONGOING";
    targetDate = ELECTION_END;
  } else {
    electionStatus = "ENDED";
  }

  const finalStatus = serverStatus !== "WAITING" ? serverStatus : electionStatus;

  // ✅ MANUAL OVERRIDE TIMER:
  // ถ้า Status จาก Server บอกว่า ONGOING (เปิด Manual)
  // ให้ปรับ TargetDate เป็นวันปิดรับคะแนนทันที (นับถอยหลังสู่การปิด)
  if (finalStatus === "ONGOING") {
    electionStatus = "ONGOING";
    targetDate = ELECTION_END;
  }

  // clamp to 0 — when MANUAL_OPEN forces ONGOING but ELECTION_END is in the past,
  // targetDate - now would go negative and render "ปิดใน -25 น." (bug). Never show negatives.
  const timeDiff = Math.max(0, targetDate - now);
  const days = Math.floor(timeDiff / (1000 * 60 * 60 * 24));
  const hours = Math.floor((timeDiff / (1000 * 60 * 60)) % 24);
  const minutes = Math.floor((timeDiff / 1000 / 60) % 60);
  const seconds = Math.floor((timeDiff / 1000) % 60);

  let countdownText = "";
  if (timeDiff <= 0) countdownText = "เร็วๆ นี้";
  else if (days > 0) countdownText = `${days} วัน ${hours} ชม. ${minutes} น.`;
  else if (hours > 0) countdownText = `${hours} ชม. ${minutes} น. ${seconds} วิ.`;
  else countdownText = `${minutes} น. ${seconds} วิ.`;

  const campaignDateString = campaignDate ? campaignDate.toLocaleDateString('th-TH', {
    timeZone: 'Asia/Bangkok', // ADM-2: pin to Bangkok so a Docker/UTC host shows the
    // same calendar day as a Thai host (byte-identical on TH). Schedule = Asia/Bangkok.
    day: 'numeric', month: 'long', year: 'numeric'
  }) : "เร็วๆ นี้";

  const isNotStarted = finalStatus === "WAITING" || finalStatus === "PRE_CAMPAIGN";

  // ✅ 4. Loading UI (คงความ Responsive เดิม)
  if ((loading || !templateReady) && finalStatus !== "ENDED") {
    return <ThemedLoadingScreen text="กำลังตรวจสอบสิทธิ์เข้าถึง..." />;
  }
  // Hard-gate on template so the classic layout never flashes before gumroad resolves.
  if (!templateReady) {
    return <ThemedLoadingScreen text="กำลังโหลด..." />;
  }


  return (
    <div className={isStudio
      ? "flex flex-col min-h-screen bg-[#14140F] font-sans overflow-x-hidden relative"
      : isVerdure
      ? "flex flex-col min-h-screen bg-[#E7F1E2] font-sans overflow-x-hidden relative"
      : isBlossom || isReceipt || isFmsOfficial || V2Results
      ? "flex flex-col min-h-screen font-sans overflow-x-hidden relative"
      : "flex flex-col min-h-screen bg-[var(--color-bg)] font-sans text-slate-900 selection:bg-[color-mix(in_srgb,var(--color-primary)_12%,white)] overflow-x-hidden relative"}
      style={!ownChrome ? { backgroundImage: 'linear-gradient(to right, color-mix(in srgb, var(--color-primary) 7%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--color-primary) 7%, transparent) 1px, transparent 1px)', backgroundSize: '46px 46px' } : undefined}>
      <PageThemeOverrides page="results" />

      {/* แถบรับรองผล — วางไว้เหนือทุกธีมจุดเดียว ธีมไหนก็เห็นเหมือนกัน */}
      {isAuthorized && isRevealed && certified && (
        <CertifiedBanner by={certified.by} at={certified.at} />
      )}

      {/* VERDURE layout (own glass-terrarium chrome); access modals below stay shared */}
      {isVerdure && isAuthorized && (
        <VerdureResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {/* BLOSSOM layout (own Candy Editorial chrome); access modals below stay shared */}
      {isBlossom && isAuthorized && (
        <BlossomResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {/* RECEIPT layout (own paper-desk chrome); access modals below stay shared.
          NO onSelectParty — receipt standings are a printed record, not links (v2-R5d) */}
      {isReceipt && isAuthorized && (
        <ReceiptResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {/* FMS OFFICIAL layout (faculty chrome); access modals below stay shared */}
      {V2Results && isAuthorized && (
        <V2Results
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}
      {isFmsOfficial && isAuthorized && (
        <FmsOfficialResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {/* GUMROAD layout (own topbar/footer); access modals below stay shared */}
      {isGumroad && isAuthorized && (
        <GumroadResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {/* STUDIO DARK layout (own rail chrome); access modals below stay shared */}
      {isStudio && isAuthorized && (
        <StudioDarkResults
          candidates={candidates}
          totalVotes={totalVotes}
          demographics={demographics}
          finalStatus={finalStatus}
          isRevealed={isRevealed}
          isNotStarted={isNotStarted}
          countdownText={mounted ? countdownText : ""}
        />
      )}

      {!ownChrome && <Navbar />}

      {!ownChrome && (
        <div className="fixed inset-0 z-0 opacity-[0.3] pointer-events-none"
          style={{ backgroundImage: 'linear-gradient(#e5e7eb 1px, transparent 1px), linear-gradient(to right, #e5e7eb 1px, transparent 1px)', backgroundSize: '40px 40px' }}>
        </div>
      )}

      {/* ✅ 5. Main Content (ครอบด้วย isAuthorized เพื่อกันการ Flash ของข้อมูล) — classic only */}
      {!ownChrome && (
      <main className={`flex-1 relative z-10 w-full max-w-7xl mx-auto px-4 md:px-6 pt-6 pb-32 md:py-10 transition-all duration-700 ${!isAuthorized ? 'opacity-0 scale-95 blur-sm' : 'opacity-100 scale-100 blur-0'}`}>

        {isAuthorized && (
          <>
            {/* Header (จากโค้ดเดิมของคุณ) */}
            <div className="text-center mb-8 lg:mb-16 mt-4 animate-fade-in-up">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[color-mix(in_srgb,var(--color-primary)_5%,transparent)] text-[var(--color-primary)] text-[10px] md:text-xs font-bold mb-3 md:mb-4 border border-[color-mix(in_srgb,var(--color-primary)_10%,transparent)]">
                <span className="relative flex h-2 w-2">
                  {/* the ping means "moving right now": not after close, not on pause */}
                  {finalStatus !== "ENDED" && finalStatus !== "CLOSED" && (
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[color-mix(in_srgb,var(--color-primary)_55%,white)] opacity-75"></span>
                  )}
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--color-primary)]"></span>
                </span>
                {/* FINAL only once announced: a closed box that is not yet announced
                    is waiting, not final, and a paused one is not updating at all */}
                {isRevealed ? "FINAL RESULT"
                  : finalStatus === "ENDED" ? "AWAITING RESULTS"
                  : finalStatus === "CLOSED" ? "PAUSED"
                  : "REAL-TIME UPDATE"}
              </div>
              <h1 className="text-2xl md:text-5xl font-black text-[var(--color-primary)] mb-2 md:mb-3 tracking-tight">
                ผลการเลือกตั้ง {globalConfig.electionName}
              </h1>
              <p className="text-slate-500 text-xs md:text-base max-w-2xl mx-auto px-4">
                ระบบเลือกตั้ง{globalConfig.organizationShort} {globalConfig.facultyName} ประจำปีการศึกษา {globalConfig.academicYearTh}
              </p>
            </div>

            {/* Stats Bar */}
            <ResultsStatsBar
              totalVotes={totalVotes}
              totalEligible={demographics.totalEligible}
              isNotStarted={isNotStarted}
            />

            {/* Candidates Section (จากโค้ดเดิมของคุณ) */}
            <div className="mb-8 lg:mb-12">
              <div className="flex flex-col lg:flex-row items-center justify-between mb-6 gap-4">
                <h2 className="text-lg lg:text-2xl font-bold text-slate-700 flex flex-wrap items-center gap-2 justify-center lg:justify-start">
                  {finalStatus === "ENDED" ? (
                    isRevealed ? (
                      <><Trophy className="w-6 h-6 lg:w-8 lg:h-8 text-yellow-500" /> สรุปผลการเลือกตั้ง</>
                    ) : (
                      <div className="flex items-center gap-2 text-[var(--color-primary)] font-bold">
                        <div className="relative flex h-3 w-3 shrink-0">
                          <span className="relative inline-flex rounded-full h-3 w-3 bg-[var(--color-primary)]"></span>
                        </div>
                        <span className="text-[13px] sm:text-lg lg:text-xl whitespace-nowrap">
                          ปิดหีบแล้ว รอประกาศผล
                        </span>
                      </div>
                    )
                  ) : finalStatus === "CLOSED" ? (
                    <div className="flex items-center gap-2 text-[var(--color-primary)] font-bold">
                      <span className="text-[13px] sm:text-lg lg:text-xl whitespace-nowrap">
                        หยุดรับคะแนนชั่วคราว
                      </span>
                    </div>
                  ) : finalStatus === "ONGOING" ? (
                    <div className="flex items-center gap-2 text-[var(--color-primary)] font-bold">
                      <div className="relative flex h-3 w-3 shrink-0">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[color-mix(in_srgb,var(--color-primary)_55%,white)] opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-3 w-3 bg-[var(--color-primary)]"></span>
                      </div>
                      <span className="text-[13px] sm:text-lg lg:text-xl whitespace-nowrap">
                        {isRevealed ? "สรุปผลคะแนนปัจจุบัน" : "ขณะนี้กำลังนับคะแนนเสียงชาว FMS"}
                      </span>
                    </div>
                  ) : (
                    <><Clock className="w-6 h-6 lg:w-8 lg:h-8 text-slate-400" aria-hidden="true" /> ยังไม่เปิดรับลงคะแนน</>
                  )}
                </h2>

                {/* only while voting runs: a paused box has no closing time to count to */}
                {finalStatus === "ONGOING" && (
                  <div className="flex items-center gap-2 text-xs lg:text-base font-bold px-4 py-2 rounded-full border shadow-sm bg-slate-100 text-slate-600 border-slate-200">
                    <span>{electionStatus === "WAITING" ? "เริ่มใน:" : "ปิดใน:"}</span>
                    <span className="font-mono text-[var(--color-primary)] text-sm lg:text-lg">{mounted ? countdownText : "..."}</span>
                  </div>
                )}
              </div>

              {finalStatus === "PRE_CAMPAIGN" ? (
                <div className="flex flex-col items-center justify-center py-20 lg:py-32 bg-white/50 border border-dashed border-slate-300 rounded-[2rem] text-center px-4 animate-in fade-in zoom-in-95 duration-500">
                  <div className="w-20 h-20 lg:w-24 lg:h-24 bg-[color-mix(in_srgb,var(--color-primary)_6%,white)] rounded-full flex items-center justify-center mb-6 shadow-sm border border-[color-mix(in_srgb,var(--color-primary)_14%,white)] animate-bounce-gentle">
                    <Megaphone className="w-10 h-10 lg:w-12 lg:h-12 text-[var(--color-primary)]" />
                  </div>
                  <h3 className="text-xl lg:text-3xl font-black text-slate-700 mb-2">ยังไม่เปิดเผยรายชื่อผู้สมัคร</h3>
                  <p className="text-slate-500 max-w-md mx-auto mb-6 text-sm lg:text-base"> ข้อมูลผู้สมัครจะเปิดเผยอย่างเป็นทางการในช่วงหาเสียงเลือกตั้ง <br className="hidden md:block" /> (ประมาณ 2 สัปดาห์ก่อนวันเลือกตั้งจริง) </p>
                  <div className="flex items-center gap-2 px-4 py-2 bg-white rounded-full border border-slate-200 shadow-sm text-xs lg:text-sm font-bold text-slate-600">
                    <Calendar size={16} className="text-[var(--color-primary)]" />
                    <span>เปิดเผยข้อมูล: {campaignDateString}</span>
                  </div>
                </div>
              ) : (
                <>
                  {/* เสมอ/ไม่มีคะแนนเลย = ไม่มีถ้วยให้ใคร (resolveVerdict) — บอกเหตุผล
                      แทนความเงียบ ไม่งั้นดูเหมือนหน้าเว็บลืมประกาศผู้ชนะ ไทยล้วนห้ามลงท้าย "." */}
                  {isRevealed && (verdict.outcome === 'tie' || verdict.outcome === 'no-votes') && (
                    <div className="mb-4 lg:mb-6 flex items-center justify-center gap-2 text-xs lg:text-base font-bold px-4 py-3 rounded-xl border border-slate-200 bg-slate-50 text-slate-600 text-center">
                      {verdict.outcome === 'tie'
                        ? 'คะแนนเท่ากัน รอคณะกรรมการตัดสิน ยังไม่ประกาศผู้ชนะ'
                        : 'ยังไม่มีคะแนน จึงยังไม่มีผลให้ประกาศ'}
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-0 sm:gap-3 lg:gap-6 bg-white sm:bg-transparent rounded-2xl overflow-hidden sm:overflow-visible border sm:border-0 border-slate-100 shadow-sm sm:shadow-none">
                    {candidates.map((candidate, index) => (
                      <ResultCard
                        key={candidate.id}
                        candidate={candidate}
                        rank={index + 1}
                        totalVotes={totalVotes}
                        status={finalStatus}
                        isRevealed={isRevealed} // ✅ ส่งสถานะเปิดเผยไปที่การ์ด
                        isFeatured={verdict.featured?.id === candidate.id}
                      />
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* Demographics */}
            <ResultsDemographics
              demographics={demographics}
              isMobile={isMobile}
              isRevealed={isRevealed}
              isEnded={finalStatus === "ENDED"}
              isNotStarted={isNotStarted}
            />
          </>
        )}
      </main>
      )}

      {/* ✅ 6. ACCESS DENIED MODAL (Logic ตัวดักหน้าช่วงเลือกตั้ง) */}
      {/* VOTE/FORM only — on MAINTENANCE this used to stack under the modal below
          and ask a student to "ทำแบบประเมิน" while the system was paused */}
      {showAccessModal && (modalType === "VOTE" || modalType === "FORM") && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-md"></div>
          <div className="relative bg-white w-full max-w-md p-8 rounded-[2.5rem] shadow-2xl animate-in fade-in zoom-in duration-300 text-center">
            <div className="w-20 h-20 bg-[color-mix(in_srgb,var(--color-primary)_6%,white)] rounded-full flex items-center justify-center mx-auto mb-6 ring-8 ring-[color-mix(in_srgb,var(--color-primary)_10%,white)]">
              <Lock className="w-10 h-10 text-[var(--color-primary)]" />
            </div>
            <h2 className="text-2xl font-black text-slate-800 mb-3">ข้อมูลถูกล็อกไว้</h2>
            <p className="text-slate-500 mb-8 leading-relaxed">
              ในช่วงการลงคะแนนเสียง <br />
              คุณต้อง **{modalType === "VOTE" ? "ลงคะแนนเลือกตั้ง" : "ทำแบบประเมิน"}** ให้เสร็จก่อน <br />
              ถึงจะสามารถเข้าดูสถิติและผลคะแนนได้
            </p>
            <div className="space-y-3">
              <button
                onClick={() => router.push(modalType === "VOTE" ? "/vote" : "/success")}
                ref={onPrimary.ref} style={onPrimary.style} className="w-full py-4 bg-[var(--color-primary)] hover:bg-[color-mix(in_srgb,var(--color-primary)_85%,black)] rounded-2xl font-bold text-lg shadow-lg shadow-[color-mix(in_srgb,var(--color-primary)_22%,transparent)] transition-all flex items-center justify-center gap-2 group"
              >
                {modalType === "VOTE" ? "ไปหน้าลงคะแนน" : "ไปทำแบบประเมิน"}
                <ArrowRight className="group-hover:translate-x-1 transition-transform" size={20} />
              </button>
              <button
                onClick={() => router.replace("/")}
                className="w-full py-4 bg-slate-100 text-slate-600 rounded-2xl font-bold hover:bg-slate-200 transition-all flex items-center justify-center gap-2"
              >
                <Home size={18} /> กลับหน้าหลัก
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MAINTENANCE MODAL */}
      {showAccessModal && modalType === "MAINTENANCE" && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-xl"></div>
          <div className="relative bg-white w-full max-w-md p-10 rounded-[3rem] shadow-2xl text-center border border-slate-100">
            <div className="w-24 h-24 bg-orange-50 rounded-full flex items-center justify-center mx-auto mb-8 ring-8 ring-orange-100/50">
              <Activity className="w-12 h-12 text-orange-500 animate-pulse" />
            </div>
            <h2 className="text-3xl font-black text-slate-800 mb-4 tracking-tight">ระบบปิดปรับปรุง</h2>
            <p className="text-slate-500 mb-10 leading-relaxed text-lg">
              ขออภัยในความไม่สะดวก <br />
              ขณะนี้ระบบปิดรับลงคะแนนชั่วคราว <br />
              เพื่อตรวจสอบข้อมูลหรือปรับปรุงระบบ
            </p>
            <button
              onClick={() => router.replace("/")}
              className="w-full py-5 bg-slate-900 text-white rounded-2xl font-bold text-lg hover:bg-slate-800 transition-all flex items-center justify-center gap-2"
            >
              <Home size={22} /> กลับหน้าหลัก
            </button>
          </div>
        </div>
      )}

      {!ownChrome && <SiteFooter className="mt-8 lg:mt-16" />}
    </div>
  );
}