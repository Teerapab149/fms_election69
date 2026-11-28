"use client";

import { useState, useEffect, useRef } from 'react';
import { baseFamilyOf } from "../../components/v2/families"; // v2 templates fall back to their base family's pages
import { resolveTemplatePage, familyFor } from "../../components/v2/resolve";
import { useRouter } from 'next/navigation';
import { getPath } from '../../utils/basePath';
import { ELECTION_YEAR_TH } from '../../utils/electionConfig';
import PartyDetailModal from '../../components/PartyDetailModal';
import VoteConfirm from '../../components/vote/VoteConfirm';
import { Loader2, Sparkles, ShieldAlert } from 'lucide-react';
// Components
import Navbar from '../../components/Navbar';
import PageThemeOverrides from '../../components/PageThemeOverrides';
import ThemedLoadingScreen from '../../components/ThemedLoadingScreen';
import SinglePartyView from '../../components/vote/SinglePartyView';
import MultiPartyView from '../../components/vote/MultiPartyView';
import GumroadVote from '../../components/vote/GumroadVote';
import StudioDarkVote from '../../components/vote/StudioDarkVote';
import VerdureVote from '../../components/vote/VerdureVote';
import FmsOfficialVote from '../../components/vote/FmsOfficialVote';
import BlossomVote from '../../components/vote/BlossomVote';
import ReceiptVote, { useBallotDrop } from '../../components/vote/ReceiptVote';
import { useVoteCast } from '../../hooks/useVoteCast';
import VoteFooter from '../../components/vote/VoteFooter';
import ErrorActionModal from '../../components/ErrorActionModal';
import PrivacyNote from '../../components/PrivacyNote';

// Hook
import { useVoteSystem } from '../../hooks/useVoteSystem';

export default function VotePage() {
  const {
    session,
    isLoading,
    isSubmitting,
    regularParties,
    specialOptions,
    isSingleParty,
    ballotIssue,

    // Selection State
    selectedPartyId,
    selectedParty,

    // Actions
    handleSelectParty,
    submitVote,

    // A vote that did not go through cleanly (see useVoteSystem / voteOutcome.mjs)
    voteError,
    dismissVoteError,
    runVoteErrorAction
  } = useVoteSystem();
  const router = useRouter();
  const handleSingleSelect = (id) => {
    handleSelectParty(id);
  };
  // Modal States (UI Only)
  const [isDetailModalOpen, setIsDetailModalOpen] = useState(false);
  const [partyForModal, setPartyForModal] = useState(null);
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false);

  // ✅ Prevent double click during redirect
  const [isRedirecting, setIsRedirecting] = useState(false);

  // Receipt retains its own paper-box scene; hooks remain unconditional.
  const { playDrop, sceneNode, dropActive } = useBallotDrop();

  // 🧱 pageLayout config for MultiPartyView (fetched from admin Page Design tab)
  const [voteConfig, setVoteConfig] = useState({});
  // Active template — drives the per-page LAYOUT dispatch (gumroad has its own).
  const [activeTemplateId, setActiveTemplateId] = useState('classic');
  // the real slug: v2 families (components/v2) render their own ballot and cast
  // scene; everything else keeps dispatching on the base family above
  const [rawTemplateId, setRawTemplateId] = useState('classic');
  const V2Vote = resolveTemplatePage(rawTemplateId, 'vote');
  const { playCast, sceneNode: castScene, castActive } = useVoteCast({ templateId: rawTemplateId });
  const confirmPending = useRef(false);
  // Everything that must lock the ballot. dropActive is receipt's paper-box scene:
  // it holds 440ms of bounce-back after a failure, after isSubmitting has cleared,
  // and without it receipt's confirm stayed live under its own animation.
  const busy = isSubmitting || isRedirecting || castActive || dropActive;
  // Gate render until the template is known — otherwise the classic layout (with
  // its own cinematic AutoIntro) flashes for a frame before the real template
  // resolves, looking like a stray "old intro".
  const [templateReady, setTemplateReady] = useState(false);

  useEffect(() => {
    const fetchConfig = async () => {
      try {
        const res = await fetch(getPath('/api/admin/page-layout'));
        if (res.ok) {
          const data = await res.json();
          if (data?.vote?.multiParty) {
            setVoteConfig(data.vote.multiParty);
          }
          if (data?.activeTemplateId) {
            setActiveTemplateId(baseFamilyOf(data.activeTemplateId));
            setRawTemplateId(data.activeTemplateId);
          }
        }
      } catch (e) {
        console.warn('Failed to fetch page layout, using defaults');
      } finally {
        setTemplateReady(true);
      }
    };
    fetchConfig();
  }, []);

  // a v2 page owns the screen: every v1 family flag below is off when it exists
  const fam = familyFor(activeTemplateId, V2Vote);
  const isGumroad = fam?.startsWith('gumroad');
  const isStudio = fam?.startsWith('studio-dark');
  const isVerdure = fam?.startsWith('verdure');
  const isBlossom = fam?.startsWith('blossom');
  const isReceipt = fam?.startsWith('receipt');
  const isFmsOfficial = fam?.startsWith('fms-official');
  // Blossom Candy Editorial ballot — MULTI (T3.2) + SINGLE booth (T3.3). BlossomVote
  // dispatches internally to BlossomSingleParty when isSingleParty.
  const useBlossomVote = isBlossom;
  // Receipt "Paper Materiality" ballot — MULTI sheet + SINGLE ink-stamp booth (R3).
  // ReceiptVote dispatches internally to ReceiptSingleParty when isSingleParty.
  const useReceiptVote = isReceipt;

  // --- Handlers ---
  const handleViewDetails = (party) => {
    setPartyForModal(party);
    setIsDetailModalOpen(true);
  };

  // Adapter for SinglePartyView to work with Footer
  // When buttons in SinglePartyView are clicked, we just update the Selection State
  const handleSingleAction = (type) => {
    if (type === 'VOTE') handleSelectParty(regularParties[0].id);
    else if (type === 'DISAPPROVE') handleSelectParty(specialOptions.disapprove?.id);
    else if (type === 'NO_VOTE') handleSelectParty(specialOptions.abstain?.id);
  };

  const onConfirmVote = async () => {
    // Synchronous lock covers the frame before React disables the confirm button.
    if (confirmPending.current || isRedirecting || isSubmitting) return;
    confirmPending.current = true;
    setIsConfirmModalOpen(false);
    let success = false;
    try {
      success = await (isReceipt ? playDrop(submitVote) : playCast(submitVote));
      if (success) {
        setIsRedirecting(true);
        router.push("/success");
      }
    } finally {
      // A failed request leaves the existing selection available for retry.
      if (!success) confirmPending.current = false;
    }
  };

  // "retry": send the same ballot again from the error dialog. The student
  // already confirmed this choice once, and the server counts one per student,
  // so a second press can never become a second vote.
  const retryVote = () => {
    dismissVoteError();
    onConfirmVote();
  };
  // Only a ballot that is still live may be closed back onto (retry / notice);
  // every other kind runs its action on Escape too.
  const voteErrorClosable = voteError?.kind === "retry" || voteError?.kind === "notice";


  // --- Render ---
  if (isLoading || !templateReady) {
    return <ThemedLoadingScreen text="กำลังตรวจสอบสิทธิ์..." />;
  }

  // 🛑 บัตรตั้งค่าไม่ครบ (เช่น พรรคเดียวแต่ไม่มีตัวเลือก "ไม่รับรอง" ในฐานข้อมูล)
  // หยุดตั้งแต่ตรงนี้ ดีกว่าปล่อยให้เลือกแล้วไปตายที่ /api/vote — แอดมินกดซ่อมได้ที่
  // แท็บตั้งค่า > ตรวจความพร้อมระบบ (ข้อ "ตัวเลือกกรณีพรรคเดียว")
  if (ballotIssue) {
    return (
      <div className="min-h-screen flex flex-col font-sans bg-[var(--color-bg,#F8F9FD)]">
        <Navbar />
        <main className="flex-grow flex items-center justify-center px-4 py-16">
          <div className="max-w-md w-full bg-white rounded-2xl border border-gray-100 shadow-sm p-8 text-center">
            <div className="mx-auto mb-4 w-14 h-14 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center">
              <ShieldAlert className="w-7 h-7" />
            </div>
            <h1 className="text-xl font-bold text-slate-800 mb-2">ยังลงคะแนนไม่ได้ตอนนี้</h1>
            <p className="text-sm text-slate-500 leading-relaxed mb-6">
              {ballotIssue}
              <br />
              กรุณาแจ้งผู้ดูแลระบบก่อนลงคะแนน
            </p>
            <button
              onClick={() => router.push('/')}
              className="w-full py-3 rounded-xl bg-[#8A2680] text-white font-bold text-sm hover:bg-[#7a2270] transition-colors"
            >
              กลับหน้าแรก
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className={isStudio
      ? "min-h-screen flex flex-col font-sans overflow-x-hidden relative bg-[#14140F]"
      : isVerdure
      ? "min-h-screen flex flex-col font-sans overflow-x-hidden relative bg-[#E7F1E2]"
      : useBlossomVote || useReceiptVote || isFmsOfficial || V2Vote
      /* fms-official owns its own footer, so it must join the families that opt
         OUT of the classic wrapper. Left in the default branch it inherited
         pb-32, and that 128px sat BELOW the rendered footer as dead page —
         measured exactly 128px of gap under the copyright bar. */
      ? "min-h-screen flex flex-col font-sans overflow-x-hidden relative"
      : "min-h-screen flex flex-col font-sans pb-32 overflow-x-hidden relative bg-[var(--color-bg)]"}>
      <PageThemeOverrides page="vote" />

      {V2Vote ? (
        // v2 family with its own ballot page: same props; it runs its own confirm
        // step, so it is handed the submit directly in both modes
        <V2Vote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={onConfirmVote}
        />
      ) : useReceiptVote ? (
        <ReceiptVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : useBlossomVote ? (
        <BlossomVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : isVerdure ? (
        <VerdureVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : isFmsOfficial ? (
        <FmsOfficialVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          // FMS Official sends the student to the full party page instead of a
          // sheet; source=vote gives that page its "กลับไปลงคะแนน" button.
          onViewDetails={(p) => { if (p?.number != null) router.push(`/party?id=${p.number}&source=vote`); }}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : isStudio ? (
        <StudioDarkVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : isGumroad ? (
        <GumroadVote
          regularParties={regularParties}
          specialOptions={specialOptions}
          selectedPartyId={selectedPartyId}
          onSelect={handleSelectParty}
          onViewDetails={handleViewDetails}
          isSingleParty={isSingleParty}
          user={session?.user}
          isSubmitting={busy}
          onConfirm={isSingleParty ? onConfirmVote : () => setIsConfirmModalOpen(true)}
        />
      ) : (
       <>
      {!isSingleParty && (
        <>
          {/* Full-bleed themed background — grid texture + soft corner blobs, same
              language as the other pages (candidates/results/closed). */}
          <div className="fixed inset-0 z-0 pointer-events-none">
            <div className="absolute top-[-10%] right-[-5%] w-[60%] md:w-[40%] h-[40%] rounded-full blur-[80px] md:blur-[120px]"
              style={{ background: 'linear-gradient(to bottom right, color-mix(in srgb, var(--color-primary) 12%, transparent), color-mix(in srgb, var(--color-accent) 12%, transparent))' }} />
            <div className="absolute bottom-[-5%] left-[-5%] w-[50%] md:w-[35%] h-[35%] rounded-full blur-[80px] md:blur-[120px]"
              style={{ background: 'linear-gradient(to top right, color-mix(in srgb, var(--color-accent) 10%, transparent), color-mix(in srgb, var(--color-primary) 10%, transparent))' }} />
            <div className="absolute inset-0"
              style={{ backgroundImage: 'linear-gradient(to right, color-mix(in srgb, var(--color-primary) 8%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--color-primary) 8%, transparent) 1px, transparent 1px)', backgroundSize: '40px 40px' }} />
          </div>
          <div className="relative z-50">
            <Navbar />
          </div>
        </>
      )}

      <main className="flex-grow container mx-auto px-4 py-8 relative z-10 max-w-4xl w-full">

        {isSingleParty ? (
          <SinglePartyView
            candidate={regularParties[0]}
            selectedPartyId={selectedPartyId}
            onSelect={handleSelectParty}
            specialOptions={specialOptions}
            user={session?.user}
          />
        ) : (
          <MultiPartyView
            regularParties={regularParties}
            specialOptions={specialOptions}
            selectedPartyId={selectedPartyId}
            onSelect={handleSelectParty} // Multi view ก็น่าจะใช้ onSelect เหมือนกัน (เช็คไฟล์ MultiPartyView ด้วยว่ารับ props ชื่ออะไร)
            onViewDetails={handleViewDetails}
            config={voteConfig}
          />
        )}

        {/* the classic wrapper reserves pb-32 for the fixed VoteFooter, so this stays clear of it */}
        {!isSingleParty && <PrivacyNote newTab className="mt-8 text-sm text-slate-600" />}
      </main>

      <VoteFooter
        selectedParty={selectedParty}
        isSubmitting={busy} // ✅ Disable when redirecting too
        variant={isSingleParty ? "single" : "multi"}
        partyPrimary={regularParties?.[0]?.themePrimary || (isSingleParty ? "var(--spv-footer-primary, #4D2A67)" : "#4D2A67")}
        partyGold={regularParties?.[0]?.themeGold || (isSingleParty ? "var(--spv-footer-gold, #CDA176)" : "#CDA176")}
        onConfirm={
          isSingleParty
            ? onConfirmVote              // ✅ single: กดใน footer modal แล้วค่อย submitVote
            : () => setIsConfirmModalOpen(true) // ✅ multi: เปิดขั้นยืนยันของ family นั้น
        }
      />
       </>
      )}

      {/* Presentation only: the submit result, never animation completion, gates navigation. */}
      {isReceipt ? sceneNode : castScene}

      {/* One error dialog for every template, shown once the cast/drop scene has
          played out its failure (never on top of it). z-[150000]: above
          SinglePartyView (99999), VoteFooter (100001) and the templates' confirm
          dialogs (9100-9600); the cast scene (200000) is gone by then. */}
      <ErrorActionModal
        isOpen={!!voteError && !castActive && !dropActive}
        zClass="z-[150000]"
        title={voteError?.title}
        message={voteError?.message}
        buttonText={voteError?.actionLabel}
        buttonHint={voteError?.actionHint}
        onAction={voteError?.kind === "retry" ? retryVote : runVoteErrorAction}
        secondaryText={voteError?.dismissLabel}
        secondaryHint={voteError?.dismissHint}
        onSecondary={dismissVoteError}
        onClose={voteErrorClosable ? dismissVoteError : runVoteErrorAction}
      />

      {/* Modals */}
      <PartyDetailModal
        party={partyForModal}
        isOpen={isDetailModalOpen}
        onClose={() => setIsDetailModalOpen(false)}
        showVoteButton={false}
      />

      {/* One confirm step, each family's own hand — VoteConfirm dispatches on the
          active template (receipt keeps its paper slip, classic keeps the original
          modal). Behaviour is shared inside it: Escape, scrim, focus and the
          submitting lock must not vary by template. */}
      {!isSingleParty && (
        <VoteConfirm
          family={activeTemplateId}
          isOpen={isConfirmModalOpen}
          onClose={() => setIsConfirmModalOpen(false)}
          onConfirm={onConfirmVote}
          party={selectedParty}
          isVoteNo={selectedParty?.number === 0}
          isDisapprove={selectedParty?.number === -1}
          isSubmitting={busy}
        />
      )}

      {/* Animation keyframes — scoped to vote page */}
      <style jsx global>{`
        @keyframes fade-in-up {
          from { opacity: 0; transform: translateY(24px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .animate-fade-in-up {
          animation: fade-in-up 0.8s cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }

        @keyframes stagger-fade-in {
          from { opacity: 0; transform: translateY(20px) scale(0.96); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }
        .animate-stagger-card {
          opacity: 0;
          animation: stagger-fade-in 0.7s cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
      `}</style>
    </div>
  );
}
