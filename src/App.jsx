import { useState, useCallback, useMemo, useRef } from "react";
import { useEffect } from "react";
import { supabase, supabaseReady } from "./lib/supabase";
import {
  Bell, Users, ClipboardCheck, Plus, Trash2, Check, X, Calendar,
  Loader2, ChevronLeft, ChevronRight, Star, RefreshCw, History,
  LayoutGrid, List, Copy, Download, Upload,
} from "lucide-react";

// ─── 저장소 (Supabase 우선, 없으면 localStorage 폴백) ────────
const storage = {
  async get(key, fallback) {
    if (!supabaseReady) {
      try {
        const raw = localStorage.getItem(key);
        return raw !== null ? JSON.parse(raw) : fallback;
      } catch { return fallback; }
    }
    try {
      const { data } = await supabase
        .from("app_data")
        .select("value")
        .eq("key", key)
        .maybeSingle();
      return data?.value ?? fallback;
    } catch { return fallback; }
  },
  async set(key, value) {
    if (!supabaseReady) {
      try { localStorage.setItem(key, JSON.stringify(value)); }
      catch (e) { console.error("저장 실패", e); }
      return;
    }
    try {
      await supabase
        .from("app_data")
        .upsert({ key, value, updated_at: new Date().toISOString() });
    } catch (e) { console.error("저장 실패", e); }
  },
};

// ─── 날짜 유틸 ────────────────────────────────────────────────
// toISOString()은 UTC 기준이라 한국(UTC+9)에서 날짜가 밀릴 수 있음 → 로컬 날짜 사용
function toLocalISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function thisSunday(base = new Date()) {
  const d = new Date(base);
  d.setDate(d.getDate() - d.getDay());
  return toLocalISODate(d);
}
function nextSunday(base = new Date()) {
  const d = new Date(base);
  const day = d.getDay();
  d.setDate(d.getDate() + (day === 0 ? 0 : 7 - day));
  return toLocalISODate(d);
}
function addWeeks(iso, n) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n * 7);
  return toLocalISODate(d);
}
function fmtKDate(iso) {
  const d = new Date(iso + "T00:00:00");
  return `${d.getMonth() + 1}월 ${d.getDate()}일 (${
    ["일", "월", "화", "수", "목", "금", "토"][d.getDay()]
  })`;
}
function fmtShort(iso) {
  const d = new Date(iso + "T00:00:00");
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
function fmtApprovedAt(isoString) {
  const d = new Date(isoString);
  return `${d.getMonth() + 1}/${d.getDate()}(${
    ["일", "월", "화", "수", "목", "금", "토"][d.getDay()]
  }) 승인`;
}

// 출석 레코드 조회 — 구형(boolean) 데이터도 새 형식으로 변환
function getAttendRecord(attendance, week, studentId) {
  const raw = attendance[week]?.[studentId];
  if (!raw) return { am: false, pm: false, cleanPre: false, cleanPost: false };
  if (typeof raw === "boolean") return { am: raw, pm: false, cleanPre: false, cleanPost: false };
  return { am: !!raw.am, pm: !!raw.pm, cleanPre: !!raw.cleanPre, cleanPost: !!raw.cleanPost };
}

// ─── 교사 배정 알고리즘 ────────────────────────────────────────
// 휴강 주를 건너뛰고 실제 수업이 있었던 직전 N주를 반환
// noClass 가 아닌 승인된 배정만 "수업 있는 주"로 인정
function getPrevClassWeeks(assignments, targetWeek, count = 2) {
  const result = [];
  let cur = addWeeks(targetWeek, -1);
  for (let i = 0; i < 26 && result.length < count; i++) {
    const d = assignments[cur];
    if (d && !d.noClass) result.push(cur);
    cur = addWeeks(cur, -1);
  }
  return result; // [P1, P2] P1이 가장 최근 수업 주
}

// 특정 교사가 2주 연속 배정된 횟수를 이력에서 계산
// (휴강 없이 바로 연이은 실제 수업 주 기준)
function getConsecutiveCount(name, assignments, field) {
  const myWeeks = Object.entries(assignments)
    .filter(([, d]) => !d.noClass && Array.isArray(d[field]) && d[field].includes(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([w]) => w);

  let count = 0;
  for (let i = 1; i < myWeeks.length; i++) {
    const prev = myWeeks[i - 1];
    const cur = myWeeks[i];
    const classWeekBetween = Object.entries(assignments).some(
      ([w, d]) => w > prev && w < cur && !d.noClass
    );
    if (!classWeekBetween) count++;
  }
  return count;
}

// 가장 최근에 배정된 주를 반환 (없으면 null)
function getLastAssignedWeek(name, assignments, field) {
  const weeks = Object.entries(assignments)
    .filter(([, d]) => !d.noClass && Array.isArray(d[field]) && d[field].includes(name))
    .map(([w]) => w)
    .sort();
  return weeks.length > 0 ? weeks[weeks.length - 1] : null;
}

// 규칙 (휴강 주 제외 기준):
//   1순위 - P1 미배정 / 부교사는 마지막 배정이 오래된 순 우선
//   2순위 - P1 배정됐으나 P1·P2 연속 아님 → consec 횟수 적은 순 우선
//   3순위 - P1·P2 모두 배정 (실질적 2연속)
function getTeacherInfo(list, assignments, targetWeek, field) {
  const [p1, p2] = getPrevClassWeeks(assignments, targetWeek, 2);
  const inP1 = new Set(p1 ? (assignments[p1]?.[field] ?? []) : []);
  const inP2 = new Set(p2 ? (assignments[p2]?.[field] ?? []) : []);
  const targetDate = new Date(targetWeek + "T00:00:00");

  return list.map((name, idx) => {
    const consecutive = p1 && p2 && inP1.has(name) && inP2.has(name);
    const tier = consecutive ? 3 : !inP1.has(name) ? 1 : 2;
    const consec = getConsecutiveCount(name, assignments, field);
    const lastWeek = getLastAssignedWeek(name, assignments, field);

    let sublabel;
    if (tier === 2) {
      sublabel = `2순위 · ${consec}회`;
    } else if (tier === 1 && field === "assist") {
      if (lastWeek === null) {
        sublabel = `1순위 · 첫 배정 · ${consec}회`;
      } else {
        const wks = Math.round(
          (targetDate - new Date(lastWeek + "T00:00:00")) / (7 * 24 * 60 * 60 * 1000)
        );
        sublabel = `1순위 · ${wks}주 전 · ${consec}회`;
      }
    } else {
      sublabel = `${tier}순위 · ${consec}회`;
    }

    return { name, tier, consec, lastWeek, idx, sublabel };
  });
}

// 화면 표시용 정렬: 티어 오름차순 → 티어 내 가중치 정렬
function sortInfosForDisplay(infos, field) {
  return [...infos].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && field === "assist") {
      // 마지막 배정이 오래된(null 포함) 순
      return (a.lastWeek ?? "") < (b.lastWeek ?? "") ? -1
           : (a.lastWeek ?? "") > (b.lastWeek ?? "") ? 1 : 0;
    }
    if (a.tier === 2) return a.consec - b.consec;
    return a.idx - b.idx;
  });
}

function suggestTeachers(list, assignments, targetWeek, count, field) {
  const infos = getTeacherInfo(list, assignments, targetWeek, field);

  const tier1 = infos.filter((t) => t.tier === 1);
  if (field === "assist") {
    tier1.sort((a, b) =>
      (a.lastWeek ?? "") < (b.lastWeek ?? "") ? -1
      : (a.lastWeek ?? "") > (b.lastWeek ?? "") ? 1 : 0
    );
  }
  const tier2 = infos.filter((t) => t.tier === 2).sort((a, b) => a.consec - b.consec);
  const tier3 = infos.filter((t) => t.tier === 3);

  return [...tier1, ...tier2, ...tier3].slice(0, count).map((t) => t.name);
}

function assembleNoticeText(notice, assignments) {
  const { date, time, topic, greeting, schedule } = notice;
  const weekData = assignments[date];
  const allTeachers =
    weekData && !weekData.noClass
      ? [...(weekData.head ?? []), ...(weekData.assist ?? [])]
      : [];
  const d = new Date(date + "T00:00:00");
  const dateStr = `${d.getMonth() + 1}월 ${d.getDate()}일(${
    ["일", "월", "화", "수", "목", "금", "토"][d.getDay()]
  })`;

  const lines = ["☆ 주일학교 중고등부 일요일 일정 안내 ☆", ""];
  if (greeting?.trim()) lines.push(greeting.trim(), "");
  lines.push(`일시: ${dateStr} ${time}`);
  if (topic?.trim()) lines.push(`성경공부 주제: ${topic.trim()}`);
  if (schedule?.trim()) lines.push("■ 세부 일정", schedule.trim());

  if (allTeachers.length > 0) {
    const teacherLine = topic?.trim()
      ? `담당교사 : ${allTeachers.join(", ")} (${topic.trim()})`
      : `담당교사 : ${allTeachers.join(", ")}`;
    lines.push("", teacherLine);
  }

  const upcomingLines = [];
  for (let i = 1; i <= 4; i++) {
    const w = addWeeks(date, i);
    const wd = new Date(w + "T00:00:00");
    const label = `${wd.getMonth() + 1}/${wd.getDate()}`;
    const wData = assignments[w];
    if (wData?.noClass) {
      upcomingLines.push(`${label} : 휴강`);
    } else if (wData?.head?.length) {
      upcomingLines.push(
        `${label} : ${[...(wData.head ?? []), ...(wData.assist ?? [])].join(", ")}`
      );
    }
  }
  if (upcomingLines.length > 0) {
    lines.push("", "## 향후 일정");
    upcomingLines.forEach((l) => lines.push(l));
  }

  return lines.join("\n");
}

// ─── 상수 / 샘플 데이터 ──────────────────────────────────────────
const GRADES = ["중1", "중2", "중3", "고1", "고2", "고3"];
const HEAD_COUNT = 4;
const ASSIST_COUNT = 1;
const HEAD_SEED = ["김은혜", "이사랑", "박소망", "정믿음", "최기쁨", "한평강"];
const ASSIST_SEED = ["윤소금", "장빛", "오나눔"];
const STUDENTS_SEED = [
  { id: "s0", name: "강민준", grade: "중1", group: "1분임" },
  { id: "s1", name: "권서윤", grade: "중1", group: "1분임" },
  { id: "s2", name: "남도현", grade: "중2", group: "1분임" },
  { id: "s3", name: "문하은", grade: "중3", group: "2분임" },
  { id: "s4", name: "백지호", grade: "고1", group: "2분임" },
  { id: "s5", name: "서예린", grade: "고1", group: "2분임" },
  { id: "s6", name: "윤시우", grade: "고2", group: "3분임" },
  { id: "s7", name: "조유나", grade: "고3", group: "3분임" },
];

// ─── App ──────────────────────────────────────────────────────
export default function App() {
  const [tab, setTab] = useState("assign");
  const [loaded, setLoaded] = useState(false);
  const [dbStatus, setDbStatus] = useState("checking"); // "checking" | "connected" | "local"

  const [notices, setNotices] = useState([]);
  const [headTeachers, setHeadTeachers] = useState([]);
  const [assistTeachers, setAssistTeachers] = useState([]);
  const [assignments, setAssignments] = useState({});
  const [students, setStudents] = useState([]);
  const [attendance, setAttendance] = useState({});
  const [attendWeek, setAttendWeek] = useState(thisSunday);
  const [defaultNoticeTime, setDefaultNoticeTime] = useState("오전 10시 30분");

  useEffect(() => {
    (async () => {
      // DB 연결 확인
      if (supabaseReady) {
        try {
          const { error } = await supabase.from("app_data").select("key").limit(1);
          setDbStatus(error ? "local" : "connected");
        } catch {
          setDbStatus("local");
        }
      } else {
        setDbStatus("local");
      }

      setNotices(await storage.get("ss_notices", []));
      setHeadTeachers(await storage.get("ss_head", HEAD_SEED));
      setAssistTeachers(await storage.get("ss_assist", ASSIST_SEED));
      setAssignments(await storage.get("ss_assignments", {}));
      setStudents(await storage.get("ss_students_v2", STUDENTS_SEED));
      setAttendance(await storage.get("ss_attendance", {}));
      setDefaultNoticeTime(await storage.get("ss_notice_time", "오전 10시 30분"));
      setLoaded(true);
    })();
  }, []);

  // 자신이 저장한 키는 실시간 수신 시 무시 (자기 업데이트 루프 방지)
  const selfUpdate = useRef(new Set());
  const persist = useCallback((key, val) => {
    selfUpdate.current.add(key);
    storage.set(key, val);
    setTimeout(() => selfUpdate.current.delete(key), 3000);
  }, []);

  // 실시간 동기화 — 다른 기기의 변경사항을 즉시 반영
  useEffect(() => {
    if (!loaded || !supabaseReady) return;
    const channel = supabase
      .channel("app_data_sync")
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "app_data" },
        ({ new: row }) => {
          if (selfUpdate.current.has(row.key)) return;
          switch (row.key) {
            case "ss_head":         setHeadTeachers(row.value);     break;
            case "ss_assist":       setAssistTeachers(row.value);   break;
            case "ss_assignments":  setAssignments(row.value);      break;
            case "ss_notices":      setNotices(row.value);          break;
            case "ss_students_v2":  setStudents(row.value);         break;
            case "ss_attendance":   setAttendance(row.value);       break;
            case "ss_notice_time":  setDefaultNoticeTime(row.value);break;
          }
        }
      )
      .subscribe();
    return () => supabase.removeChannel(channel);
  }, [loaded]);

  if (!loaded) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400">
        <Loader2 className="animate-spin mr-2" size={20} /> 불러오는 중…
      </div>
    );
  }

  const tabs = [
    { id: "assign", label: "교사 배정", icon: Users },
    { id: "notice", label: "주간 공지", icon: Bell },
    { id: "attend", label: "출석부", icon: ClipboardCheck },
  ];

  return (
    <div className="min-h-screen bg-stone-50 text-slate-800 font-sans">
      <div className="max-w-3xl mx-auto px-4 py-6">
        <header className="mb-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-amber-700">
              <Calendar size={18} />
              <span className="text-xs font-medium tracking-wide uppercase">
                Sunday School
              </span>
            </div>
            {dbStatus === "connected" && (
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block" />
                DB 연결됨
              </span>
            )}
            {dbStatus === "local" && (
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 inline-block" />
                로컬 저장
              </span>
            )}
            {dbStatus === "checking" && (
              <span className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <Loader2 size={11} className="animate-spin" /> 연결 확인 중
              </span>
            )}
          </div>
          <h1 className="text-2xl font-semibold mt-1 text-slate-900">
            주일학교 운영 보드
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            공지·교사 배정·출석을 한 곳에서 관리하고 이력을 확인하세요.
          </p>
        </header>

        <nav className="flex gap-1 p-1 bg-white rounded-xl border border-stone-200 mb-6">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg text-sm font-medium transition ${
                  active
                    ? "bg-amber-600 text-white"
                    : "text-slate-500 hover:bg-stone-100"
                }`}
              >
                <Icon size={16} />
                {t.label}
              </button>
            );
          })}
        </nav>

        {tab === "assign" && (
          <AssignTab
            headTeachers={headTeachers}
            assistTeachers={assistTeachers}
            assignments={assignments}
            setHeadTeachers={(v) => { setHeadTeachers(v); persist("ss_head", v); }}
            setAssistTeachers={(v) => { setAssistTeachers(v); persist("ss_assist", v); }}
            setAssignments={(v) => { setAssignments(v); persist("ss_assignments", v); }}
          />
        )}
        {tab === "notice" && (
          <NoticeTab
            notices={notices}
            assignments={assignments}
            defaultNoticeTime={defaultNoticeTime}
            setNotices={(v) => { setNotices(v); persist("ss_notices", v); }}
            setDefaultNoticeTime={(v) => { setDefaultNoticeTime(v); persist("ss_notice_time", v); }}
          />
        )}
        {tab === "attend" && (
          <AttendTab
            week={attendWeek}
            setWeek={setAttendWeek}
            students={students}
            attendance={attendance}
            setStudents={(v) => { setStudents(v); persist("ss_students_v2", v); }}
            setAttendance={(v) => { setAttendance(v); persist("ss_attendance", v); }}
          />
        )}

        <DataSync
          notices={notices}
          headTeachers={headTeachers}
          assistTeachers={assistTeachers}
          assignments={assignments}
          students={students}
          attendance={attendance}
          defaultNoticeTime={defaultNoticeTime}
          setNotices={(v) => { setNotices(v); persist("ss_notices", v); }}
          setHeadTeachers={(v) => { setHeadTeachers(v); persist("ss_head", v); }}
          setAssistTeachers={(v) => { setAssistTeachers(v); persist("ss_assist", v); }}
          setAssignments={(v) => { setAssignments(v); persist("ss_assignments", v); }}
          setStudents={(v) => { setStudents(v); persist("ss_students_v2", v); }}
          setAttendance={(v) => { setAttendance(v); persist("ss_attendance", v); }}
          setDefaultNoticeTime={(v) => { setDefaultNoticeTime(v); persist("ss_notice_time", v); }}
        />
      </div>
    </div>
  );
}

// ─── WeekNav ──────────────────────────────────────────────────
function WeekNav({ week, setWeek, label }) {
  const shift = (n) => {
    const d = new Date(week + "T00:00:00");
    d.setDate(d.getDate() + n * 7);
    setWeek(toLocalISODate(d));
  };
  return (
    <div className="flex items-center justify-between bg-white border border-stone-200 rounded-xl px-3 py-2 mb-4">
      <button
        onClick={() => shift(-1)}
        className="p-1.5 rounded-lg hover:bg-stone-100 text-slate-500"
      >
        <ChevronLeft size={18} />
      </button>
      <div className="text-center">
        <div className="text-sm font-semibold text-slate-900">
          {fmtKDate(week)} 주일
        </div>
        {label && (
          <div className="text-[11px] text-amber-600 font-medium">{label}</div>
        )}
      </div>
      <button
        onClick={() => shift(1)}
        className="p-1.5 rounded-lg hover:bg-stone-100 text-slate-500"
      >
        <ChevronRight size={18} />
      </button>
    </div>
  );
}

// ─── Segmented ────────────────────────────────────────────────
function Segmented({ value, onChange, options }) {
  return (
    <div className="inline-flex p-0.5 bg-stone-100 rounded-lg">
      {options.map((o) => (
        <button
          key={o.id}
          onClick={() => onChange(o.id)}
          className={`flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-medium transition ${
            value === o.id
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-500"
          }`}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ─── AssignTab ────────────────────────────────────────────────
function AssignTab({
  headTeachers, assistTeachers, assignments,
  setHeadTeachers, setAssistTeachers, setAssignments,
}) {
  const [view, setView] = useState("draft");
  const [assignWeek, setAssignWeek] = useState(nextSunday);
  const [rosterOpen, setRosterOpen] = useState(false);

  const weekData = assignments[assignWeek];
  const isNoClass = !!weekData?.noClass;
  const isApproved = !!weekData && !weekData.noClass;

  const weekLabel = (() => {
    if (assignWeek === nextSunday()) return "다음 주일";
    if (assignWeek === thisSunday()) return "이번 주일";
    return "";
  })();

  const handleApprove = (head, assist) => {
    setAssignments({
      ...assignments,
      [assignWeek]: { head, assist, approvedAt: new Date().toISOString() },
    });
  };

  const handleRevoke = () => {
    const next = { ...assignments };
    delete next[assignWeek];
    setAssignments(next);
  };

  const handleSetNoClass = (reason) => {
    setAssignments({
      ...assignments,
      [assignWeek]: { noClass: true, reason, setAt: new Date().toISOString() },
    });
  };

  const handleUpdateNoClass = (reason) => {
    setAssignments({
      ...assignments,
      [assignWeek]: { ...weekData, reason },
    });
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <Segmented
          value={view}
          onChange={setView}
          options={[
            { id: "draft", label: "배정 관리", icon: <Users size={13} /> },
            { id: "history", label: "이력", icon: <History size={13} /> },
          ]}
        />
      </div>

      {view === "draft" && (
        <>
          <WeekNav week={assignWeek} setWeek={setAssignWeek} label={weekLabel} />

          {isNoClass ? (
            <NoClassCard
              data={weekData}
              onRevoke={handleRevoke}
              onUpdate={handleUpdateNoClass}
            />
          ) : isApproved ? (
              <ApprovedCard approved={weekData} onRevoke={handleRevoke} />
          ) : (
            <>
              <DraftCard
                key={assignWeek}
                week={assignWeek}
                headTeachers={headTeachers}
                assistTeachers={assistTeachers}
                assignments={assignments}
                onApprove={handleApprove}
              />
              <NoClassSetter onSet={handleSetNoClass} />
            </>
          )}

          <div className="mt-4">
            <button
              onClick={() => setRosterOpen((p) => !p)}
              className="w-full flex items-center justify-between px-4 py-3 bg-white border border-stone-200 rounded-xl text-sm font-medium text-slate-700 hover:bg-stone-50 transition"
            >
              <span>교사 명단 관리</span>
              <span className="text-slate-400 text-xs">
                {rosterOpen ? "접기 ▲" : "펼치기 ▼"}
              </span>
            </button>
            {rosterOpen && (
              <div className="space-y-4 mt-3">
                <RosterEditor
                  title="정교사 명단"
                  hint="순서가 동점 처리(티어 내 우선순위) 기준이 됩니다."
                  list={headTeachers}
                  setList={setHeadTeachers}
                  color="amber"
                />
                <RosterEditor
                  title="부교사 명단"
                  hint="순서가 동점 처리 기준이 됩니다."
                  list={assistTeachers}
                  setList={setAssistTeachers}
                  color="emerald"
                />
              </div>
            )}
          </div>
        </>
      )}

      {view === "history" && <AssignHistory assignments={assignments} />}
    </div>
  );
}

// ─── DraftCard ────────────────────────────────────────────────
// key={assignWeek}으로 마운트되어 주 변경 시 완전 초기화됨
function DraftCard({ week, headTeachers, assistTeachers, assignments, onApprove }) {
  const [draftInit] = useState(() => ({
    head: suggestTeachers(headTeachers, assignments, week, HEAD_COUNT, "head"),
    assist: suggestTeachers(assistTeachers, assignments, week, ASSIST_COUNT, "assist"),
  }));

  const [selectedHead, setSelectedHead] = useState(draftInit.head);
  const [selectedAssist, setSelectedAssist] = useState(draftInit.assist);

  const headInfos = useMemo(
    () => sortInfosForDisplay(getTeacherInfo(headTeachers, assignments, week, "head"), "head"),
    [headTeachers, assignments, week]
  );
  const assistInfos = useMemo(
    () => sortInfosForDisplay(getTeacherInfo(assistTeachers, assignments, week, "assist"), "assist"),
    [assistTeachers, assignments, week]
  );

  const toggleHead = (name) =>
    setSelectedHead((prev) =>
      prev.includes(name)
        ? prev.filter((n) => n !== name)
        : prev.length < HEAD_COUNT
        ? [...prev, name]
        : prev
    );

  const toggleAssist = (name) =>
    setSelectedAssist((prev) =>
      prev.includes(name)
        ? prev.filter((n) => n !== name)
        : prev.length < ASSIST_COUNT
        ? [...prev, name]
        : prev
    );

  return (
    <div className="space-y-4">
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-100 flex items-center justify-between">
          <span className="text-sm font-semibold text-slate-900">배정 초안</span>
          <span className="text-[11px] text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full font-medium">
            자동 생성 · 수정 후 승인
          </span>
        </div>
        <div className="p-4 space-y-4">
          <TeacherPicker
            title={`정교사 · ${selectedHead.length} / ${HEAD_COUNT}명 선택`}
            infos={headInfos}
            selected={selectedHead}
            onToggle={toggleHead}
            color="amber"
          />
          <div className="h-px bg-stone-100" />
          <TeacherPicker
            title={`부교사 · ${selectedAssist.length} / ${ASSIST_COUNT}명 선택`}
            infos={assistInfos}
            selected={selectedAssist}
            onToggle={toggleAssist}
            color="emerald"
          />
        </div>
      </div>

      <button
        onClick={() => onApprove(selectedHead, selectedAssist)}
        className="w-full flex items-center justify-center gap-2 bg-amber-600 hover:bg-amber-700 text-white font-semibold py-3 rounded-xl transition"
      >
        <Check size={18} /> 배정 승인하기
      </button>
    </div>
  );
}

// ─── TeacherPicker ────────────────────────────────────────────
function TeacherPicker({ title, infos, selected, onToggle, color }) {
  const selCls =
    color === "amber"
      ? "bg-amber-600 text-white border-amber-600"
      : "bg-emerald-600 text-white border-emerald-600";
  const tier1Cls =
    color === "amber"
      ? "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
      : "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100";

  return (
    <div>
      <p className="text-xs font-medium text-slate-600 mb-2">{title}</p>
      <div className="flex flex-wrap gap-2">
        {infos.map(({ name, tier, sublabel }) => {
          const isSelected = selected.includes(name);
          let cls;
          if (isSelected) {
            cls = selCls;
          } else if (tier === 1) {
            cls = tier1Cls;
          } else if (tier === 3) {
            cls = "border-stone-200 text-slate-400 bg-stone-50 hover:bg-stone-100";
          } else {
            cls = "border-stone-300 text-slate-600 hover:bg-stone-50";
          }

          const labelCls = isSelected
            ? "text-white/70"
            : tier === 1
            ? color === "amber" ? "text-amber-500" : "text-emerald-500"
            : tier === 3
            ? "text-stone-400"
            : "text-slate-400";

          return (
            <button
              key={name}
              onClick={() => onToggle(name)}
              className={`flex flex-col items-center px-3 py-1.5 rounded-lg border text-sm font-medium transition ${cls}`}
            >
              {name}
              <span className={`text-[10px] mt-0.5 leading-none ${labelCls}`}>
                {sublabel}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ─── ApprovedCard ─────────────────────────────────────────────
function ApprovedCard({ approved, onRevoke }) {
  return (
    <div className="bg-white border border-emerald-200 rounded-xl overflow-hidden">
      <div className="px-4 py-3 bg-emerald-50 border-b border-emerald-100 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Check size={15} className="text-emerald-600" />
          <span className="text-sm font-semibold text-emerald-900">승인됨</span>
          <span className="text-xs text-emerald-700">
            {fmtApprovedAt(approved.approvedAt)}
          </span>
        </div>
        <button
          onClick={onRevoke}
          className="text-xs text-slate-400 hover:text-red-500 flex items-center gap-1 transition"
        >
          <RefreshCw size={12} /> 승인 취소
        </button>
      </div>
      <div className="p-4">
        <TeacherSection
          title="정교사"
          sub={`${HEAD_COUNT}명`}
          color="amber"
          people={approved.head ?? []}
          icon={Star}
        />
        <div className="h-px bg-stone-100 my-3" />
        <TeacherSection
          title="부교사"
          sub={`${ASSIST_COUNT}명`}
          color="emerald"
          people={approved.assist ?? []}
          icon={Users}
        />
      </div>
    </div>
  );
}

// ─── NoClassCard ─────────────────────────────────────────────
function NoClassCard({ data, onRevoke, onUpdate }) {
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState(data.reason || "");

  const save = () => {
    onUpdate(reason);
    setEditing(false);
  };

  return (
    <div className="bg-white border border-stone-300 rounded-xl overflow-hidden">
      <div className="px-4 py-3 bg-stone-100 border-b border-stone-200 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold text-stone-600 bg-stone-200 px-2 py-0.5 rounded-full tracking-wide">
            휴강
          </span>
          {data.setAt && (
            <span className="text-xs text-stone-500">{fmtApprovedAt(data.setAt)}</span>
          )}
        </div>
        <button
          onClick={onRevoke}
          className="text-xs text-slate-400 hover:text-red-500 flex items-center gap-1 transition"
        >
          <X size={12} /> 휴강 취소
        </button>
      </div>
      <div className="p-4">
        {editing ? (
          <div className="space-y-2">
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && save()}
              placeholder="휴강 사유"
              autoFocus
              className="w-full px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
            />
            <div className="flex gap-2">
              <button
                onClick={save}
                className="bg-stone-700 hover:bg-stone-800 text-white text-sm px-3 py-1.5 rounded-lg transition"
              >
                저장
              </button>
              <button
                onClick={() => setEditing(false)}
                className="text-sm text-slate-500 px-3 py-1.5"
              >
                취소
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-600">
              {data.reason || <span className="text-slate-400 italic">사유 미입력</span>}
            </span>
            <button
              onClick={() => { setReason(data.reason || ""); setEditing(true); }}
              className="text-xs text-amber-600 hover:text-amber-700 transition"
            >
              수정
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── NoClassSetter ────────────────────────────────────────────
function NoClassSetter({ onSet }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");

  const confirm = () => {
    onSet(reason.trim());
    setReason("");
    setOpen(false);
  };

  return (
    <div className="mt-3 bg-white border border-stone-200 rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center justify-between px-4 py-3 text-sm text-slate-500 hover:bg-stone-50 transition"
      >
        <span>이 주 휴강으로 설정</span>
        <span className="text-slate-400 text-xs">{open ? "접기 ▲" : "펼치기 ▼"}</span>
      </button>
      {open && (
        <div className="border-t border-stone-100 p-4 space-y-3">
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && confirm()}
            placeholder="휴강 사유 (예: 수련회, 방학, 추석연휴)"
            autoFocus
            className="w-full px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          <button
            onClick={confirm}
            className="flex items-center gap-1.5 bg-stone-600 hover:bg-stone-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
          >
            <Check size={15} /> 휴강 설정
          </button>
        </div>
      )}
    </div>
  );
}

// ─── TeacherSection ───────────────────────────────────────────
function TeacherSection({ title, sub, color, people, icon: Icon }) {
  const tone =
    color === "amber"
      ? "text-amber-700 bg-amber-50 border-amber-200"
      : "text-emerald-700 bg-emerald-50 border-emerald-200";
  return (
    <div>
      <div className="flex items-center gap-2 mb-2.5">
        <Icon
          size={15}
          className={color === "amber" ? "text-amber-600" : "text-emerald-600"}
        />
        <span className="text-sm font-semibold text-slate-800">{title}</span>
        <span className="text-xs text-slate-400">{sub}</span>
      </div>
      {people.length === 0 ? (
        <p className="text-sm text-slate-400">없음</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {people.map((p, i) => (
            <span
              key={i}
              className={`inline-flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-lg border ${tone}`}
            >
              <span className="opacity-50 text-xs">{i + 1}</span>
              {p}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── AssignHistory ────────────────────────────────────────────
function AssignHistory({ assignments }) {
  const sorted = Object.entries(assignments).sort(([a], [b]) =>
    b.localeCompare(a)
  );

  if (sorted.length === 0) {
    return (
      <Empty text="아직 이력이 없습니다. 배정 승인 또는 휴강 설정 후 이력이 쌓입니다." />
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-400">총 {sorted.length}주 이력 · 최근순</p>
      {sorted.map(([week, data]) => (
        <div
          key={week}
          className={`bg-white rounded-xl p-4 border ${
            data.noClass ? "border-stone-200" : "border-stone-200"
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-semibold text-slate-900">
              {fmtKDate(week)}
            </span>
            {data.noClass ? (
              <span className="text-[11px] font-semibold text-stone-500 bg-stone-100 px-2 py-0.5 rounded-full">
                휴강
              </span>
            ) : (
              <span className="text-xs text-slate-400">
                {fmtApprovedAt(data.approvedAt)}
              </span>
            )}
          </div>
          {data.noClass ? (
            <p className="text-sm text-slate-500">{data.reason || "사유 미입력"}</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {(data.head ?? []).map((t, i) => (
                <span
                  key={i}
                  className="text-xs px-2 py-0.5 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg"
                >
                  {t}
                </span>
              ))}
              {(data.assist ?? []).map((t, i) => (
                <span
                  key={i}
                  className="text-xs px-2 py-0.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg"
                >
                  {t}
                </span>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── RosterEditor ─────────────────────────────────────────────
function RosterEditor({ title, hint, list, setList, color }) {
  const [name, setName] = useState("");
  const add = () => {
    const n = name.trim();
    if (!n || list.includes(n)) return;
    setList([...list, n]);
    setName("");
  };
  const remove = (t) => setList(list.filter((x) => x !== t));
  const move = (i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    setList(next);
  };
  const dot = color === "amber" ? "bg-amber-400" : "bg-emerald-400";
  return (
    <div className="bg-white border border-stone-200 rounded-xl p-4">
      <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
      <p className="text-xs text-slate-400 mt-0.5 mb-3">{hint}</p>
      {list.length > 0 && (
        <div className="space-y-1.5 mb-3">
          {list.map((t, i) => (
            <div
              key={t}
              className="flex items-center gap-2 bg-stone-50 rounded-lg px-2.5 py-1.5"
            >
              <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
              <span className="text-xs text-slate-400 w-4">{i + 1}</span>
              <span className="flex-1 text-sm text-slate-700">{t}</span>
              <button
                onClick={() => move(i, -1)}
                disabled={i === 0}
                className="text-slate-300 hover:text-slate-600 disabled:opacity-30 text-xs px-1"
              >
                ▲
              </button>
              <button
                onClick={() => move(i, 1)}
                disabled={i === list.length - 1}
                className="text-slate-300 hover:text-slate-600 disabled:opacity-30 text-xs px-1"
              >
                ▼
              </button>
              <button
                onClick={() => remove(t)}
                className="text-slate-300 hover:text-red-500"
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="이름 추가"
          className="flex-1 px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
        />
        <button
          onClick={add}
          className="flex items-center gap-1 bg-stone-700 hover:bg-stone-800 text-white text-sm px-3 py-2 rounded-lg"
        >
          <Plus size={15} /> 추가
        </button>
      </div>
    </div>
  );
}

// ─── NoticeTab ────────────────────────────────────────────────
function NoticeTab({ notices, setNotices, assignments, defaultNoticeTime, setDefaultNoticeTime }) {
  const [view, setView] = useState("write");
  const [noticeWeek, setNoticeWeek] = useState(nextSunday);

  const weekLabel = (() => {
    if (noticeWeek === nextSunday()) return "다음 주일";
    if (noticeWeek === thisSunday()) return "이번 주일";
    return "";
  })();

  const existingNotice = notices.find((n) => n.date === noticeWeek);

  const handleSave = (data) => {
    if (existingNotice) {
      setNotices(notices.map((n) => (n.id === existingNotice.id ? { ...n, ...data } : n)));
    } else {
      setNotices([
        { id: Date.now().toString(), createdAt: new Date().toISOString(), ...data },
        ...notices,
      ]);
    }
  };

  const handleDelete = (id) => setNotices(notices.filter((n) => n.id !== id));

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <Segmented
          value={view}
          onChange={setView}
          options={[
            { id: "write", label: "작성", icon: <Plus size={13} /> },
            { id: "history", label: "이력", icon: <History size={13} /> },
          ]}
        />
      </div>

      {view === "write" && (
        <>
          <WeekNav week={noticeWeek} setWeek={setNoticeWeek} label={weekLabel} />
          <NoticeForm
            key={noticeWeek}
            week={noticeWeek}
            assignments={assignments}
            notices={notices}
            existingNotice={existingNotice}
            defaultTime={defaultNoticeTime}
            onTimeChange={setDefaultNoticeTime}
            onSave={handleSave}
          />
        </>
      )}

      {view === "history" && (
        <NoticeHistory notices={notices} assignments={assignments} onDelete={handleDelete} />
      )}
    </div>
  );
}

// ─── NoticeForm ───────────────────────────────────────────────
// key={week}으로 마운트되어 주 변경 시 완전 초기화됨
function NoticeForm({ week, assignments, notices, existingNotice, defaultTime, onTimeChange, onSave }) {
  const [time, setTime] = useState(existingNotice?.time ?? defaultTime);
  const [topic, setTopic] = useState(existingNotice?.topic ?? "");
  const [greeting, setGreeting] = useState(existingNotice?.greeting ?? "");
  const [schedule, setSchedule] = useState(existingNotice?.schedule ?? "");
  const [showPreview, setShowPreview] = useState(false);
  const [copied, setCopied] = useState(false);

  const weekData = assignments[week];
  const teachers =
    weekData && !weekData.noClass
      ? [...(weekData.head ?? []), ...(weekData.assist ?? [])].join(", ")
      : null;

  const upcoming = useMemo(
    () =>
      [1, 2, 3, 4].map((i) => {
        const w = addWeeks(week, i);
        const wd = new Date(w + "T00:00:00");
        const label = `${wd.getMonth() + 1}/${wd.getDate()}`;
        const d = assignments[w];
        if (d?.noClass) return { label, text: "휴강", type: "noClass" };
        if (d?.head?.length)
          return {
            label,
            text: [...(d.head ?? []), ...(d.assist ?? [])].join(", "),
            type: "approved",
          };
        return { label, text: "미정", type: "unknown" };
      }),
    [week, assignments]
  );

  const copyPrevSchedule = () => {
    const prev = notices
      .filter((n) => n.date < week && n.schedule)
      .sort((a, b) => b.date.localeCompare(a.date));
    if (prev.length > 0) setSchedule(prev[0].schedule);
  };

  const assembled = useMemo(
    () => assembleNoticeText({ date: week, time, topic, greeting, schedule }, assignments),
    [week, time, topic, greeting, schedule, assignments]
  );

  const handleTimeChange = (v) => {
    setTime(v);
    onTimeChange(v);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(assembled);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.warn("클립보드 복사 실패", error);
    }
  };

  return (
    <div className="space-y-3">
      {/* 담당교사 (자동) */}
      <div className="bg-white border border-stone-200 rounded-xl px-4 py-3">
        <p className="text-[11px] text-slate-400 mb-0.5">담당교사 (배정 탭 승인 후 자동)</p>
        <p className={`text-sm font-medium ${teachers ? "text-slate-900" : "text-slate-400"}`}>
          {teachers ?? "배정 미확정"}
        </p>
      </div>

      {/* 시작 시간 */}
      <div className="bg-white border border-stone-200 rounded-xl p-4">
        <label className="text-xs font-medium text-slate-600 block mb-1.5">
          시작 시간{" "}
          <span className="text-slate-400 font-normal text-[11px]">· 변경하면 다음 공지 기본값으로 저장</span>
        </label>
        <input
          value={time}
          onChange={(e) => handleTimeChange(e.target.value)}
          placeholder="오전 10시 30분"
          className="w-full px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
        />
      </div>

      {/* 성경공부 주제 */}
      <div className="bg-white border border-stone-200 rounded-xl p-4">
        <label className="text-xs font-medium text-slate-600 block mb-1.5">성경공부 주제</label>
        <input
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="이사야 포럼 57회"
          className="w-full px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
        />
      </div>

      {/* 인사말 */}
      <div className="bg-white border border-stone-200 rounded-xl p-4">
        <label className="text-xs font-medium text-slate-600 block mb-1.5">인사말</label>
        <textarea
          value={greeting}
          onChange={(e) => setGreeting(e.target.value)}
          placeholder="안녕하세요 ^^ 이번 주일 일정을 안내드립니다."
          rows={3}
          className="w-full px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none"
        />
      </div>

      {/* 세부 일정 */}
      <div className="bg-white border border-stone-200 rounded-xl p-4">
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs font-medium text-slate-600">■ 세부 일정</label>
          <button
            onClick={copyPrevSchedule}
            className="text-xs text-amber-600 hover:text-amber-700 flex items-center gap-1 transition"
          >
            <RefreshCw size={11} /> 이전 주 복사
          </button>
        </div>
        <textarea
          value={schedule}
          onChange={(e) => setSchedule(e.target.value)}
          placeholder={"10:25 ~ 10:35  집합 및 찬송\n10:35 ~ 11:20  성경공부\n11:20 ~ 12:25  전체 예배"}
          rows={5}
          className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none font-mono leading-relaxed"
        />
      </div>

      {/* 향후 일정 (자동) */}
      <div className="bg-white border border-stone-200 rounded-xl p-4">
        <p className="text-xs font-medium text-slate-600 mb-2">## 향후 일정 (자동 생성)</p>
        <div className="space-y-1.5">
          {upcoming.map(({ label, text, type }) => (
            <div key={label} className="flex gap-3 text-sm">
              <span className="text-slate-400 shrink-0 w-9">{label}</span>
              <span
                className={
                  type === "noClass"
                    ? "text-stone-600 font-medium"
                    : type === "unknown"
                    ? "text-slate-300"
                    : "text-slate-700"
                }
              >
                {text}
              </span>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-slate-400 mt-2">
          교사 배정 탭에서 향후 주간을 승인하면 자동 반영됩니다
        </p>
      </div>

      {/* 미리보기 */}
      <button
        onClick={() => setShowPreview((p) => !p)}
        className="w-full flex items-center justify-between px-4 py-3 bg-white border border-stone-200 rounded-xl text-sm text-slate-600 hover:bg-stone-50 transition"
      >
        <span className="font-medium">전체 미리보기</span>
        <span className="text-xs text-slate-400">{showPreview ? "접기 ▲" : "펼치기 ▼"}</span>
      </button>
      {showPreview && (
        <div className="bg-stone-50 border border-stone-200 rounded-xl p-4">
          <pre className="text-xs text-slate-700 whitespace-pre-wrap font-sans leading-relaxed">
            {assembled}
          </pre>
        </div>
      )}

      {/* 버튼 */}
      <div className="flex gap-3 pb-2">
        <button
          onClick={handleCopy}
          className={`flex-1 flex items-center justify-center gap-2 font-semibold py-3 rounded-xl transition ${
            copied
              ? "bg-emerald-600 text-white"
              : "bg-amber-600 hover:bg-amber-700 text-white"
          }`}
        >
          <Copy size={16} />
          {copied ? "복사됨!" : "카카오톡 복사"}
        </button>
        <button
          onClick={() => onSave({ date: week, time, topic, greeting, schedule })}
          className="flex items-center justify-center gap-1.5 bg-stone-700 hover:bg-stone-800 text-white font-medium px-5 py-3 rounded-xl transition text-sm"
        >
          <Check size={15} /> 저장
        </button>
      </div>
    </div>
  );
}

// ─── NoticeHistory ────────────────────────────────────────────
function NoticeHistory({ notices, assignments, onDelete }) {
  const [copiedId, setCopiedId] = useState(null);
  const sorted = [...notices].sort((a, b) => b.date.localeCompare(a.date));

  const handleCopy = async (n) => {
    const text = assembleNoticeText(n, assignments);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(n.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch (error) {
      console.warn("클립보드 복사 실패", error);
    }
  };

  if (sorted.length === 0) return <Empty text="저장된 공지가 없습니다." />;

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-400">총 {sorted.length}건 · 최근순</p>
      {sorted.map((n) => {
        const weekData = assignments[n.date];
        const teachers =
          weekData && !weekData.noClass
            ? [...(weekData.head ?? []), ...(weekData.assist ?? [])].join(", ")
            : null;
        const isCopied = copiedId === n.id;
        return (
          <div key={n.id} className="bg-white border border-stone-200 rounded-xl p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex-1 min-w-0">
                <span className="text-[11px] font-medium text-amber-700 bg-amber-50 px-2 py-0.5 rounded">
                  {fmtKDate(n.date)}
                </span>
                {(n.topic || n.title) && (
                  <p className="text-sm font-semibold text-slate-900 mt-1 truncate">
                    {n.topic || n.title}
                  </p>
                )}
                {teachers && (
                  <p className="text-xs text-slate-500 mt-0.5 truncate">{teachers}</p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => handleCopy(n)}
                  className={`text-xs px-2.5 py-1.5 rounded-lg border transition flex items-center gap-1 ${
                    isCopied
                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                      : "bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100"
                  }`}
                >
                  <Copy size={11} /> {isCopied ? "완료" : "복사"}
                </button>
                <button
                  onClick={() => onDelete(n.id)}
                  className="text-slate-300 hover:text-red-500 transition p-1"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── AttendTab ────────────────────────────────────────────────
function AttendTab({
  week, setWeek, students, attendance, setStudents, setAttendance,
}) {
  const [mode, setMode] = useState("entry");
  const [grouped, setGrouped] = useState(true);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            {
              id: "entry",
              label: "출석 입력",
              icon: <ClipboardCheck size={13} />,
            },
            { id: "history", label: "이력", icon: <History size={13} /> },
          ]}
        />
        {mode === "entry" && (
          <Segmented
            value={grouped ? "g" : "a"}
            onChange={(v) => setGrouped(v === "g")}
            options={[
              { id: "g", label: "분임별", icon: <LayoutGrid size={13} /> },
              { id: "a", label: "전체", icon: <List size={13} /> },
            ]}
          />
        )}
      </div>
      {mode === "entry" ? (
        <AttendEntry
          week={week}
          setWeek={setWeek}
          students={students}
          setStudents={setStudents}
          attendance={attendance}
          setAttendance={setAttendance}
          grouped={grouped}
        />
      ) : (
        <AttendHistory
          students={students}
          attendance={attendance}
          setWeek={setWeek}
          setMode={setMode}
        />
      )}
    </div>
  );
}

function AttendEntry({
  week, setWeek, students, setStudents, attendance, setAttendance, grouped,
}) {
  const toggle = (id, field) => {
    const cur = getAttendRecord(attendance, week, id);
    setAttendance({
      ...attendance,
      [week]: { ...(attendance[week] || {}), [id]: { ...cur, [field]: !cur[field] } },
    });
  };

  const amCount = students.filter((s) => getAttendRecord(attendance, week, s.id).am).length;
  const pmCount = students.filter((s) => getAttendRecord(attendance, week, s.id).pm).length;

  const groups = useMemo(() => {
    const seen = [];
    students.forEach((s) => {
      const g = s.group || "미지정";
      if (!seen.includes(g)) seen.push(g);
    });
    return seen;
  }, [students]);

  return (
    <div>
      <WeekNav
        week={week}
        setWeek={setWeek}
        label={week === thisSunday() ? "이번 주" : ""}
      />
      <div className="grid grid-cols-3 gap-3 mb-5">
        <Stat label="전체 인원" value={`${students.length}명`} />
        <Stat label="오전 출석" value={`${amCount}명`} accent />
        <Stat label="오후 출석" value={`${pmCount}명`} accent />
      </div>

      {students.length === 0 ? (
        <div className="bg-white border border-stone-200 rounded-xl mb-5">
          <div className="p-6">
            <Empty text="등록된 학생이 없습니다. 아래에서 추가하세요." />
          </div>
        </div>
      ) : grouped ? (
        <div className="space-y-4 mb-5">
          {groups.map((g) => {
            const members = students.filter(
              (s) => (s.group || "미지정") === g
            );
            const gp = members.filter((s) => {
              const r = getAttendRecord(attendance, week, s.id);
              return r.am || r.pm;
            }).length;
            return (
              <div
                key={g}
                className="bg-white border border-stone-200 rounded-xl overflow-hidden"
              >
                <div className="flex items-center justify-between px-4 py-2.5 bg-stone-50 border-b border-stone-100">
                  <span className="text-sm font-semibold text-slate-800">
                    {g}
                  </span>
                  <span className="text-xs text-slate-500">
                    {gp}/{members.length} 출석
                  </span>
                </div>
                <div className="divide-y divide-stone-100">
                  {members.map((s) => (
                    <StudentRow
                      key={s.id}
                      s={s}
                      record={getAttendRecord(attendance, week, s.id)}
                      onToggle={toggle}
                      onRemove={(id) =>
                        setStudents(students.filter((x) => x.id !== id))
                      }
                      showGroup={false}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="bg-white border border-stone-200 rounded-xl divide-y divide-stone-100 mb-5">
          {students.map((s) => (
            <StudentRow
              key={s.id}
              s={s}
              record={getAttendRecord(attendance, week, s.id)}
              onToggle={toggle}
              onRemove={(id) =>
                setStudents(students.filter((x) => x.id !== id))
              }
              showGroup={true}
            />
          ))}
        </div>
      )}

      <StudentAdder students={students} setStudents={setStudents} />
    </div>
  );
}

const ATTEND_FIELDS = [
  { key: "am",       label: "오전",   on: "bg-amber-500 text-white border-amber-500" },
  { key: "pm",       label: "오후",   on: "bg-sky-500 text-white border-sky-500" },
  { key: "cleanPre", label: "수업전", on: "bg-emerald-500 text-white border-emerald-500" },
  { key: "cleanPost",label: "마무리", on: "bg-purple-500 text-white border-purple-500" },
];

function StudentRow({ s, record, onToggle, onRemove, showGroup }) {
  const attended = record.am || record.pm;
  return (
    <div className="flex items-center gap-2 px-4 py-2.5">
      <div className="flex-1 min-w-0">
        <span className={`text-sm font-medium ${attended ? "text-slate-900" : "text-slate-400"}`}>
          {s.name}
        </span>
        <span className="text-xs text-slate-400 ml-1.5">
          {s.grade}{showGroup && s.group ? ` · ${s.group}` : ""}
        </span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {ATTEND_FIELDS.map(({ key, label, on }) => (
          <button
            key={key}
            onClick={() => onToggle(s.id, key)}
            className={`text-[11px] px-2 py-1 rounded-lg border font-medium transition ${
              record[key] ? on : "bg-stone-100 text-slate-400 border-stone-200 hover:bg-stone-200"
            }`}
          >
            {label}
          </button>
        ))}
        <button onClick={() => onRemove(s.id)} className="text-slate-300 hover:text-red-500 transition ml-0.5">
          <Trash2 size={15} />
        </button>
      </div>
    </div>
  );
}

function StudentAdder({ students, setStudents }) {
  const [name, setName] = useState("");
  const [grade, setGrade] = useState(GRADES[0]);
  const [group, setGroup] = useState("");
  const existingGroups = useMemo(() => {
    const s = new Set(students.map((x) => x.group).filter(Boolean));
    return [...s];
  }, [students]);

  const add = () => {
    const n = name.trim();
    if (!n) return;
    setStudents([
      ...students,
      { id: `s${Date.now()}`, name: n, grade, group: group.trim() || "미지정" },
    ]);
    setName("");
    setGroup("");
  };

  return (
    <div className="bg-white border border-stone-200 rounded-xl p-4">
      <h2 className="text-sm font-semibold text-slate-900 mb-3">학생 추가</h2>
      <div className="flex flex-wrap gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="이름"
          className="flex-1 min-w-[120px] px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
        />
        <select
          value={grade}
          onChange={(e) => setGrade(e.target.value)}
          className="px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 bg-white"
        >
          {GRADES.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
        <input
          value={group}
          onChange={(e) => setGroup(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          list="group-list"
          placeholder="분임 (예: 1분임)"
          className="w-32 px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
        />
        <datalist id="group-list">
          {existingGroups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <button
          onClick={add}
          className="flex items-center gap-1 bg-stone-700 hover:bg-stone-800 text-white text-sm px-3 py-2 rounded-lg"
        >
          <Plus size={15} /> 추가
        </button>
      </div>
    </div>
  );
}

function AttendHistory({ students, attendance, setWeek, setMode }) {
  const weeks = useMemo(
    () =>
      Object.keys(attendance)
        .sort((a, b) => b.localeCompare(a))
        .slice(0, 12),
    [attendance]
  );

  if (weeks.length === 0) {
    return (
      <Empty text="아직 출석 기록이 없습니다. 출석을 입력하면 이력이 쌓입니다." />
    );
  }

  const studentRate = (id) => {
    let p = 0;
    weeks.forEach((w) => {
      const r = getAttendRecord(attendance, w, id);
      if (r.am || r.pm) p++;
    });
    return weeks.length ? Math.round((p / weeks.length) * 100) : 0;
  };
  const weekCount = (w) =>
    students.filter((s) => {
      const r = getAttendRecord(attendance, w, s.id);
      return r.am || r.pm;
    }).length;

  return (
    <div>
      <p className="text-xs text-slate-400 mb-3">
        최근 {weeks.length}주 기록 · 칸을 누르면 해당 주로 이동
      </p>
      <div className="bg-white border border-stone-200 rounded-xl overflow-x-auto">
        <table className="text-sm border-collapse min-w-full">
          <thead>
            <tr className="border-b border-stone-200">
              <th className="text-left font-medium text-slate-500 px-3 py-2 sticky left-0 bg-white z-10 whitespace-nowrap">
                학생
              </th>
              {weeks.map((w) => (
                <th
                  key={w}
                  className="font-medium text-slate-500 px-2 py-2 text-center whitespace-nowrap"
                >
                  <button
                    className="hover:text-amber-600"
                    onClick={() => {
                      setWeek(w);
                      setMode("entry");
                    }}
                  >
                    {fmtShort(w)}
                  </button>
                </th>
              ))}
              <th className="font-medium text-slate-500 px-3 py-2 text-center whitespace-nowrap">
                출석률
              </th>
            </tr>
          </thead>
          <tbody>
            {students.map((s) => (
              <tr key={s.id} className="border-b border-stone-50">
                <td className="px-3 py-2 sticky left-0 bg-white z-10 whitespace-nowrap">
                  <span className="font-medium text-slate-800">{s.name}</span>
                  <span className="text-xs text-slate-400 ml-1.5">
                    {s.grade}
                  </span>
                </td>
                {weeks.map((w) => {
                  const r = getAttendRecord(attendance, w, s.id);
                  return (
                    <td key={w} className="px-2 py-1.5 text-center">
                      <div className="inline-flex flex-col items-center gap-0.5">
                        <span
                          className={`inline-block w-3 h-3 rounded-full ${r.am ? "bg-amber-400" : "bg-stone-100"}`}
                          title="오전"
                        />
                        <span
                          className={`inline-block w-3 h-3 rounded-full ${r.pm ? "bg-sky-400" : "bg-stone-100"}`}
                          title="오후"
                        />
                        <span
                          className={`inline-block w-3 h-3 rounded-full ${r.cleanPre ? "bg-emerald-400" : "bg-stone-100"}`}
                          title="수업전 청소"
                        />
                        <span
                          className={`inline-block w-3 h-3 rounded-full ${r.cleanPost ? "bg-purple-400" : "bg-stone-100"}`}
                          title="마무리 청소"
                        />
                      </div>
                    </td>
                  );
                })}
                <td className="px-3 py-2 text-center font-medium text-slate-700">
                  {studentRate(s.id)}%
                </td>
              </tr>
            ))}
            <tr className="bg-stone-50 font-medium">
              <td className="px-3 py-2 sticky left-0 bg-stone-50 z-10 text-slate-600">
                주별 출석
              </td>
              {weeks.map((w) => (
                <td key={w} className="px-2 py-2 text-center text-slate-600">
                  {weekCount(w)}
                </td>
              ))}
              <td className="px-3 py-2" />
            </tr>
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 mt-3 text-xs text-slate-400">
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-full bg-amber-400 inline-block" /> 오전 출석
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-full bg-sky-400 inline-block" /> 오후 출석
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-full bg-emerald-400 inline-block" /> 수업전 청소
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-full bg-purple-400 inline-block" /> 마무리 청소
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-full bg-stone-200 inline-block" /> 미기록
        </span>
      </div>
    </div>
  );
}

// ─── 공통 UI ──────────────────────────────────────────────────
function Stat({ label, value, accent }) {
  return (
    <div
      className={`rounded-xl p-3 text-center border ${
        accent
          ? "bg-emerald-50 border-emerald-200"
          : "bg-white border-stone-200"
      }`}
    >
      <div className="text-xs text-slate-500 mb-0.5">{label}</div>
      <div
        className={`text-lg font-semibold ${
          accent ? "text-emerald-700" : "text-slate-900"
        }`}
      >
        {value}
      </div>
    </div>
  );
}
function Empty({ text }) {
  return (
    <div className="text-center text-sm text-slate-400 py-8">{text}</div>
  );
}

// ─── DataSync ─────────────────────────────────────────────────
function DataSync({
  notices, headTeachers, assistTeachers, assignments, students, attendance, defaultNoticeTime,
  setNotices, setHeadTeachers, setAssistTeachers, setAssignments, setStudents, setAttendance, setDefaultNoticeTime,
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(null); // null | "ok" | "error"
  const fileRef = useRef(null);

  const handleExport = () => {
    const data = {
      version: 1,
      exportedAt: new Date().toISOString(),
      ss_head: headTeachers,
      ss_assist: assistTeachers,
      ss_assignments: assignments,
      ss_notices: notices,
      ss_students_v2: students,
      ss_attendance: attendance,
      ss_notice_time: defaultNoticeTime,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `sunday-school-${toLocalISODate(new Date())}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImport = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (!window.confirm("현재 데이터가 모두 파일 내용으로 교체됩니다. 계속하시겠습니까?")) {
      e.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = JSON.parse(ev.target.result);
        if (data.ss_head !== undefined) setHeadTeachers(data.ss_head);
        if (data.ss_assist !== undefined) setAssistTeachers(data.ss_assist);
        if (data.ss_assignments !== undefined) setAssignments(data.ss_assignments);
        if (data.ss_notices !== undefined) setNotices(data.ss_notices);
        if (data.ss_students_v2 !== undefined) setStudents(data.ss_students_v2);
        if (data.ss_attendance !== undefined) setAttendance(data.ss_attendance);
        if (data.ss_notice_time !== undefined) setDefaultNoticeTime(data.ss_notice_time);
        setStatus("ok");
        setTimeout(() => setStatus(null), 4000);
      } catch {
        setStatus("error");
        setTimeout(() => setStatus(null), 4000);
      }
      e.target.value = "";
    };
    reader.readAsText(file);
  };

  return (
    <div className="mt-8 border-t border-stone-200 pt-4">
      <button
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center justify-between text-sm text-slate-400 hover:text-slate-600 transition py-1"
      >
        <span>데이터 내보내기 / 가져오기</span>
        <span className="text-xs">{open ? "접기 ▲" : "펼치기 ▼"}</span>
      </button>

      {open && (
        <div className="mt-3 bg-white border border-stone-200 rounded-xl p-4 space-y-3">
          <p className="text-xs text-slate-500 leading-relaxed">
            모든 데이터(교사·학생·배정·공지·출석)를 JSON 파일로 저장하거나,
            다른 기기에서 내보낸 파일을 불러와 동일한 데이터를 사용할 수 있습니다.
          </p>
          <div className="flex gap-3">
            <button
              onClick={handleExport}
              className="flex-1 flex items-center justify-center gap-2 bg-stone-700 hover:bg-stone-800 text-white text-sm font-medium py-2.5 rounded-xl transition"
            >
              <Download size={15} /> 내보내기
            </button>
            <button
              onClick={() => fileRef.current?.click()}
              className="flex-1 flex items-center justify-center gap-2 bg-white border border-amber-300 text-amber-700 hover:bg-amber-50 text-sm font-medium py-2.5 rounded-xl transition"
            >
              <Upload size={15} /> 가져오기
            </button>
            <input ref={fileRef} type="file" accept=".json" onChange={handleImport} className="hidden" />
          </div>
          {status === "ok" && (
            <div className="flex items-center gap-2 text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
              <Check size={14} /> 데이터를 성공적으로 불러왔습니다.
            </div>
          )}
          {status === "error" && (
            <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <X size={14} /> 파일을 읽는 데 실패했습니다. JSON 형식을 확인해주세요.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
