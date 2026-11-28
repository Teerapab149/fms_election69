import { NextResponse } from "next/server";
import { db } from "../../../lib/db";
import { requireAdmin } from "../../../lib/auth/adminCheck";
import { loadResultsSnap } from "../../../lib/election/resultsCache.mjs";
import { resultsStatus } from "../../../lib/election/systemStatus.mjs";
import { readElectionState } from "../../../lib/election/liveStatus";

export const dynamic = "force-dynamic";

// The body every caller gets, admin or not. `isAdmin` only widens the turnout
// breakdown (see the visibility policy below); the tally is gated the same for
// everyone.
async function buildResultsBody(isAdmin) {
  const now = Date.now();

  const systemConfig = await db.systemConfig.findFirst({ where: { id: 1 } });
  const { systemMode: mode, start, end, campaignStart: CAMPAIGN_START } = readElectionState(systemConfig, now);

  // Mode + schedule + reveal → status, one ladder in lib/election/systemStatus.mjs
  // (resultsStatus: END first, PRE_CAMPAIGN, unknown mode = time-based, showResult).
  const isShowResult = systemConfig?.showResult;
  const { status } = resultsStatus({
    systemMode: mode,
    start,
    end,
    campaignStart: CAMPAIGN_START,
    showResult: isShowResult,
    now,
  });

  const validYears = ['ปี 1', 'ปี 2', 'ปี 3', 'ปี 4'];
  // Per-party tally = Candidate.score, the single source of truth (P2,
  // 2026-06-12). The vote API maintains it atomically with each ballot append
  // (P0-2 + v2-SEC), and RESET_VOTES zeroes it. Under v2-SEC ballots are
  // anonymous + encrypted, so results NEVER reads a per-voter link — score is
  // the frozen record by construction. scripts/reconcile-scores.js audits
  // score against the (chained) ballot box; run it before revealing results
  // (runbook §5.1). Counting ballots live here (the old `_count.voters` with a
  // year filter) silently DROPPED legitimate votes whenever a voter's `year`
  // changed after casting (e.g. the yearly student import) — score counts what
  // was cast.
  const allCandidatesRaw = await db.candidate.findMany({
    include: { members: true }
  });
  const allCandidates = allCandidatesRaw.map(c => ({
    ...c,
    score: c.score || 0
  }));

  const realCandidates = allCandidates.filter(c => c.number > 0);
  const noVoteOption = allCandidates.find(c => c.number === 0);
  const disapproveOption = allCandidates.find(c => c.number === -1);

  let finalCandidates = [];

  if (realCandidates.length === 1) {
    finalCandidates = [...realCandidates];
    if (disapproveOption) finalCandidates.push(disapproveOption);
    if (noVoteOption) finalCandidates.push(noVoteOption);
  } else {
    finalCandidates = [...realCandidates];
    if (noVoteOption) finalCandidates.push(noVoteOption);
  }

  // Sorting Logic — sort by score ONLY once results are revealed. The ORDER
  // itself says who is leading: it used to sort on "ENDED" too, so between
  // closing and the committee's announcement the scores were zeroed below but
  // the list still came back ranked (ballot-secrecy policy 2026-06-10).
  if (isShowResult) {
    finalCandidates.sort((a, b) => {
      const scoreDiff = b.score - a.score;
      if (scoreDiff !== 0) return scoreDiff;
      const isPartyA = a.number > 0;
      const isPartyB = b.number > 0;
      if (isPartyA && !isPartyB) return -1;
      if (!isPartyA && isPartyB) return 1;
      return a.number - b.number;
    });
  } else {
    finalCandidates.sort((a, b) => {
      const isPartyA = a.number > 0;
      const isPartyB = b.number > 0;
      if (isPartyA && !isPartyB) return -1;
      if (!isPartyA && isPartyB) return 1;
      return a.number - b.number;
    });
  }

  const totalEligible = await db.user.count({ where: { year: { in: validYears } } });
  let totalVotesReal = await db.user.count({ where: { isVoted: true, year: { in: validYears } } });

  // Participation by group (VOTED) + the denominator (ELIGIBLE) so the admin
  // turnout view can show "ปี 3 บัญชี: 12/40 (30%)" and chase the low ones.
  const cAll = { _count: { _all: true } };
  const votedWhere = { isVoted: true, year: { in: validYears } };
  const eligWhere = { year: { in: validYears } };
  // orderBy pins the row order — Postgres groupBy without it is
  // nondeterministic, which shuffled the demographics arrays between requests.
  const [majorVoted, yearVoted, genderVoted, majorElig, yearElig, genderElig] = await Promise.all([
    db.user.groupBy({ by: ['major'],  where: votedWhere, ...cAll, orderBy: { major: 'asc' } }),
    db.user.groupBy({ by: ['year'],   where: votedWhere, ...cAll, orderBy: { year: 'asc' } }),
    db.user.groupBy({ by: ['gender'], where: votedWhere, ...cAll, orderBy: { gender: 'asc' } }),
    db.user.groupBy({ by: ['major'],  where: eligWhere,  ...cAll, orderBy: { major: 'asc' } }),
    db.user.groupBy({ by: ['year'],   where: eligWhere,  ...cAll, orderBy: { year: 'asc' } }),
    db.user.groupBy({ by: ['gender'], where: eligWhere,  ...cAll, orderBy: { gender: 'asc' } }),
  ]);

  // ── Visibility policy (ballot secrecy, 2026-06-10) ──────────────────────
  // PER-PARTY TALLY: hidden for EVERYONE (incl. admin) until showResult — so
  //   nobody sees who's leading mid-vote (bias / leak risk). No admin bypass.
  // TURNOUT BY GROUP: admin sees it live (chase low-turnout years/majors);
  //   the public sees it only once results are revealed. (Public behaviour
  //   unchanged — it was already gated on isShowResult.)
  const hideTally = !isShowResult;
  const showBreakdown = isAdmin || isShowResult;
  const started = !(status === "WAITING" || status === "PRE_CAMPAIGN");

  if (hideTally) {
    finalCandidates = finalCandidates.map(c => ({ ...c, score: 0 }));
  }
  if (!started) {
    totalVotesReal = 0; // before polls open, even the running total is hidden
  }

  // Build each breakdown from the ELIGIBLE groups so 0%-turnout groups still
  // appear (those are exactly the ones the committee needs to chase).
  // A user with no value for the field (gender and major are often empty on
  // imported accounts) lands in an "ไม่ระบุ" row instead of vanishing, so the
  // voted and eligible counts of every breakdown add up to the overall totals.
  // Gender is also normalised (M/F/male/female/ชาย/หญิง) into Thai labels and
  // merged, so "M" and "ชาย" are one row. Counts only: never a party.
  const UNKNOWN = 'ไม่ระบุ';
  const GENDER_LABEL = { m: 'ชาย', male: 'ชาย', 'ชาย': 'ชาย', f: 'หญิง', female: 'หญิง', 'หญิง': 'หญิง' };
  // import-students stores the registry's branch CODE (subKeyid) in User.major and
  // the branch name beside it in subMajorNameThai, so the breakdown used to read
  // "00", "01". Show the name wherever the registry gave one for that code; a code
  // with no known name (an SSO-only account, an old import) stays as it is.
  const majorName = new Map();
  if (showBreakdown && started) {
    const named = await db.user.findMany({
      where: { major: { not: null }, subMajorNameThai: { not: null } },
      distinct: ['major'],
      select: { major: true, subMajorNameThai: true },
    });
    for (const u of named) {
      const code = String(u.major).trim();
      const name = String(u.subMajorNameThai).trim();
      if (code && name) majorName.set(code, name);
    }
  }
  const labelOf = (raw, key) => {
    const v = raw == null ? '' : String(raw).trim();
    if (v === '') return UNKNOWN;
    if (key === 'gender') return GENDER_LABEL[v.toLowerCase()] || v;
    if (key === 'major') return majorName.get(v) || v;
    return v;
  };
  const sumBy = (rows, key) => {
    const m = new Map();
    for (const r of rows) {
      const name = labelOf(r[key], key);
      m.set(name, (m.get(name) || 0) + r._count._all);
    }
    return m;
  };
  const mkGroup = (votedRows, eligRows, key) => {
    const voted = sumBy(votedRows, key);
    const elig = sumBy(eligRows, key);
    const names = [...elig.keys()];
    // a voted group that is somehow missing from eligible still has to show
    for (const n of voted.keys()) if (!elig.has(n)) names.push(n);
    return names
      .map(name => ({ name, value: voted.get(name) || 0, eligible: elig.get(name) || 0 }))
      .sort((a, b) => (a.name === UNKNOWN) - (b.name === UNKNOWN));
  };

  return {
    status: status,
    // additive: the admin overview countdown reads it (liveSystemStatus needs
    // the mode); the same value /api/check-status already hands the public.
    systemMode: mode,
    totalVotes: totalVotesReal,
    candidates: finalCandidates,
    campaignDate: CAMPAIGN_START,
    stats: {
      totalEligible: totalEligible,
      byMajor:  (showBreakdown && started) ? mkGroup(majorVoted,  majorElig,  'major')  : [],
      byYear:   (showBreakdown && started) ? mkGroup(yearVoted,   yearElig,   'year')   : [],
      byGender: (showBreakdown && started) ? mkGroup(genderVoted, genderElig, 'gender') : [],
    },
    isRevealed: !!isShowResult,
    // Who signed off on this result, for the banner on the results page. Set by
    // the staff account that pressed รับรองผล — see api/admin/dashboard.
    certified: systemConfig?.globalConfig?.ballotsAnonymized
      ? {
          by: systemConfig?.globalConfig?.certifiedBy || null,
          at: systemConfig?.globalConfig?.certifiedAt || null,
        }
      : null,
  };
}

export async function GET(request) {
  try {
    // ✅ Admin sees live scores (bypasses isHideScore); everyone else gets masked
    // data until showResult. Verified via NextAuth session OR admin_token JWT cookie.
    const isAdmin = (await requireAdmin(request)).ok;

    // Public callers share one short snapshot (lib/election/resultsCache.mjs):
    // every open /results tab polls this route, and each computation is nine
    // queries on the database that is taking the votes. Admins never read from
    // or write to it — their body carries the live turnout breakdown.
    const body = isAdmin
      ? await buildResultsBody(true)
      : await loadResultsSnap(() => buildResultsBody(false));
    return NextResponse.json(body);

  } catch (error) {
    console.error("Auth Error:", error);
    return NextResponse.json({ error: "Auth Failed / Decryption Error" }, { status: 403 });
  }
}