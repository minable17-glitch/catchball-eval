import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_BALL_PARAMS, DEFAULT_EVENT_PARAMS, detectEvents, makeColorMask, sampleBallParams, summarize } from './analysis.js';
import { analyzeVideo, previewMask } from './analyzer.js';
import { loadPoseLandmarker } from './pose.js';
import { addRecord, deleteRecord, exportRecordsToExcel, exportSheetsToExcel, loadRecords, todayKST } from './records.js';
import { DEFAULT_GUIDE, DEFAULT_ROUND, deleteSubmission, moveSubmissionRound, setReview, fetchVideo, getSavedTeacherUsername, getSettings, listLabelCounts, listResults, listScores, listSubmissions, maxFor, parseRoster, rosterFromTable, saveScores, saveResult, setSetting, teacherLogin, teacherLogout, teacherMe, teacherSignup } from './api.js';
import { disconnectDrive as driveDisconnect, driveStatus, startDriveConnect } from './drive.js';
import Label from './Label.jsx';
import Grade from './Grade.jsx';
import ReviewMemo from './ReviewMemo.jsx';
import ScoreBoard from './ScoreBoard.jsx';
import { PARTICIPATION_ROUND, studentStatus } from './scoring.js';

const FPS_OPTIONS = [
  { value: 10, label: '빠르게 (초당 10장)' },
  { value: 15, label: '보통 (초당 15장) · 추천' },
  { value: 20, label: '꼼꼼하게 (초당 20장)' },
];

// 일부 영상(특히 브라우저에서 녹화한 webm)은 길이 정보가 없어 duration 이 Infinity 로 나옴.
// 끝으로 한 번 건너뛰면 브라우저가 실제 길이를 알아냄.
function ensureDuration(video) {
  if (Number.isFinite(video.duration)) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      video.removeEventListener('durationchange', done);
      video.currentTime = 0;
      resolve();
    };
    const timer = setTimeout(done, 3000);
    video.addEventListener('durationchange', done);
    video.currentTime = 1e9;
  });
}

function fmtTime(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

export default function App() {
  // ── 학생 정보 ──
  const [info, setInfo] = useState({ date: todayKST(), className: '', student1: '', student2: '', memo: '' });
  // ── 영상 ──
  const [videoUrl, setVideoUrl] = useState(null);
  const [videoName, setVideoName] = useState('');
  const [duration, setDuration] = useState(null);
  // ── 설정 ──
  const [fps, setFps] = useState(15);
  const [usePose, setUsePose] = useState(true);
  const [ballParams, setBallParams] = useState({ ...DEFAULT_BALL_PARAMS });
  const [minTravel, setMinTravel] = useState(DEFAULT_EVENT_PARAMS.minTravel);
  // ── 기준 찍기 (채점자가 첫 장면에서 공·두 아이 발을 눌러 줌) ──
  const [calib, setCalib] = useState({ ball: null, params: null, players: [] }); // ball: {x,y}, players: [{x, footY}]
  const [calibStep, setCalibStep] = useState(0); // 0 공, 1 왼쪽 아이 발, 2 오른쪽 아이 발, 3 끝
  const [calibMsg, setCalibMsg] = useState('');
  const [calibTime, setCalibTime] = useState(0.5);
  const [calibMag, setCalibMag] = useState(null); // 공을 잡은 자리 확대 그림
  const [showSettings, setShowSettings] = useState(false);
  const [maskPreview, setMaskPreview] = useState(null); // { url, found }
  // ── 분석 상태 ──
  const [status, setStatus] = useState('idle'); // idle | loading | pose | analyzing | done | error
  const [progress, setProgress] = useState({ index: 0, total: 0 });
  const [errorMsg, setErrorMsg] = useState('');
  const [poseNote, setPoseNote] = useState('');
  const [track, setTrack] = useState(null);
  const [groundY, setGroundY] = useState(null);
  const [events, setEvents] = useState([]);
  const [foundRatio, setFoundRatio] = useState(null);
  // ── 기록 ──
  const [records, setRecords] = useState(() => loadRecords());
  const [toast, setToast] = useState('');
  // ── 선생님 로그인(수파베이스) + 제출 목록 ──
  const [teacher, setTeacher] = useState(null); // {id, username}
  const [loginDraft, setLoginDraft] = useState(() => ({ username: getSavedTeacherUsername(), password: '', code: '' }));
  const [signupMode, setSignupMode] = useState(false);
  const [loginState, setLoginState] = useState('checking'); // checking | out | busy | in
  const [loginMsg, setLoginMsg] = useState('');
  const [submissions, setSubmissions] = useState([]);
  const [sheetResults, setSheetResults] = useState([]);
  const [labelCounts, setLabelCounts] = useState({}); // submissionId → {n, nPresent}
  const [labeling, setLabeling] = useState(null); // 공 표시 중인 제출물
  const [grading, setGrading] = useState(null); // 직접 채점 중인 제출물
  const [scores, setScores] = useState([]); // 학생별·회차별 점수
  const [scoresReady, setScoresReady] = useState(true); // 점수 표(v4 SQL)가 있는지
  const [classFilter, setClassFilter] = useState('전체'); // 제출 목록을 반별로 보기
  const [memoOpenId, setMemoOpenId] = useState(null); // 목록에서 메모 쓰는 중인 영상
  const [reviewOnly, setReviewOnly] = useState(false); // 확인 필요로 표시한 영상만 보기
  const [scoreSaving, setScoreSaving] = useState(false);
  const scoreQueue = useRef(Promise.resolve()); // 점수 저장은 누른 순서대로
  const [fetchingId, setFetchingId] = useState(null);
  const [fetchPct, setFetchPct] = useState(null);
  const [currentSubmissionId, setCurrentSubmissionId] = useState(null);
  // ── 제출 설정 (명렬표, 촬영 안내, 촬영 시간, 드라이브 연결) ──
  const [cfg, setCfg] = useState(null); // 서버에서 읽은 설정
  const [cfgDraft, setCfgDraft] = useState({ roster: '', guideText: '', maxSeconds: 60, allowResubmit: true, roundsText: '', openRound: '', rules: {} });
  const [roundFilter, setRoundFilter] = useState('전체'); // 제출 목록·결과 표를 회차별로 보기
  const [cfgMsg, setCfgMsg] = useState('');
  const [cfgBusy, setCfgBusy] = useState(false);
  const [showCfg, setShowCfg] = useState(false);
  const [driveState, setDriveState] = useState({ status: 'none', msg: '', email: '' }); // none | checking | ok | bad
  const pendingMarksRef = useRef(null);
  const apiReady = !!teacher;

  const videoRef = useRef(null);
  const overlayRef = useRef(null);
  const abortRef = useRef(null);
  const poseRef = useRef(null);
  const fpsRef = useRef(fps);
  const liveRef = useRef({ recent: [] });
  useEffect(() => { fpsRef.current = fps; }, [fps]);

  const stats = useMemo(() => summarize(events), [events]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(''), 2500);
    return () => clearTimeout(id);
  }, [toast]);

  // 영상 URL 정리
  useEffect(() => () => { if (videoUrl) URL.revokeObjectURL(videoUrl); }, [videoUrl]);

  // ── 선생님 로그인 / 제출 목록 ──
  const refreshFromServer = useCallback(async () => {
    const [subs, res, counts, st, sc] = await Promise.all([listSubmissions(), listResults(), listLabelCounts().catch(() => ({})), getSettings().catch((e) => { console.warn('설정 읽기 실패 (v2 SQL 실행 전?)', e); return null; }), listScores().catch((e) => { console.warn('점수 읽기 실패 (v4 SQL 실행 전?)', e); return null; })]);
    setSubmissions(subs);
    setScores(sc || []); setScoresReady(sc != null);
    setSheetResults(res);
    setLabelCounts(counts || {});
    if (st) {
      setCfg(st);
      setCfgDraft({ roster: st.roster, guideText: st.guideText, maxSeconds: st.maxSeconds, allowResubmit: st.allowResubmit, roundsText: st.rounds.join('\n'), openRound: st.openRound, rules: st.scoreRules });
      setDriveState((d) => (d.status === 'checking' || d.msg ? d : st.driveOn ? { status: 'ok', msg: '', email: st.driveEmail } : { status: 'none', msg: '', email: '' }));
    }
  }, []);

  // 페이지를 열 때 이미 로그인된 선생님이 있으면 그대로 이어감
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await teacherMe();
        if (cancelled) return;
        if (me) { setTeacher(me); await refreshFromServer(); setLoginState('in'); }
        else setLoginState('out');
      } catch (e) {
        if (!cancelled) { setLoginState('out'); setLoginMsg(e?.message || ''); }
      }
    })();
    return () => { cancelled = true; };
  }, [refreshFromServer]);

  const doLogin = async () => {
    if (!loginDraft.username.trim() || !loginDraft.password) { setLoginMsg('아이디와 비밀번호를 입력해 주세요.'); return; }
    setLoginState('busy'); setLoginMsg('');
    try {
      const me = signupMode ? await teacherSignup(loginDraft) : await teacherLogin(loginDraft);
      setTeacher(me);
      await refreshFromServer();
      setLoginState('in');
      setSignupMode(false);
      setLoginDraft((d) => ({ ...d, password: '', code: '' }));
    } catch (e) {
      setLoginState('out'); setLoginMsg(e?.message || '로그인에 실패했습니다.');
    }
  };

  const doLogout = async () => {
    await teacherLogout();
    setTeacher(null); setSubmissions([]); setSheetResults([]); setLoginState('out'); setSignupMode(false);
  };

  const gradeSubmission = async (item) => {
    setFetchingId(item.id); setFetchPct(null);
    try {
      const blob = await fetchVideo(item.path, (p) => setFetchPct(Math.round(p * 100)));
      setInfo((v) => ({ ...v, date: item.date || v.date, className: item.className, student1: item.student1, student2: item.student2, memo: '' }));
      setCurrentSubmissionId(item.id);
      pendingMarksRef.current = Array.isArray(item.playerMarks) && item.playerMarks.length === 2 ? item.playerMarks.map((m) => ({ x: Number(m.x), footY: Number(m.footY), name: m.name || null })) : null;
      onPickFile(blob, item.fileName || 'video.webm');
      setTimeout(() => document.getElementById('cb-auto-video')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
    } catch (e) {
      setToast(e?.message || '영상을 가져오지 못했습니다.');
    } finally {
      setFetchingId(null); setFetchPct(null);
    }
  };

  // ── 제출 설정 저장 / 드라이브 연결 ──
  const saveCfg = async () => {
    setCfgBusy(true); setCfgMsg('');
    try {
      await setSetting('roster', cfgDraft.roster);
      await setSetting('guide_text', cfgDraft.guideText);
      await setSetting('max_seconds', String(Math.max(10, Math.min(600, Number(cfgDraft.maxSeconds) || 60))));
      await setSetting('allow_resubmit', cfgDraft.allowResubmit ? '1' : '0');
      const rounds = [...new Set(cfgDraft.roundsText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean))];
      if (rounds.length) {
        await setSetting('rounds', rounds.join('\n'));
      }
      try { await setSetting('score_rules', JSON.stringify(cfgDraft.rules || {})); } catch (e) { console.warn('만점 기준 저장 실패 (v4 SQL 실행 전?)', e); }
      const st = await getSettings();
      setCfg(st);
      setCfgMsg(`저장했습니다. 명렬표 ${st.classes.length}개 반, ${st.classes.reduce((n, c) => n + c.students.length, 0)}명.`);
    } catch (e) {
      setCfgMsg('저장 실패: ' + (e?.message || ''));
    } finally { setCfgBusy(false); }
  };

  // 구글 드라이브 연결: 구글 허락 화면으로 갔다가 이 화면으로 돌아옴 (?drive=ok)
  const connectDrive = async () => {
    setDriveState({ status: 'checking', msg: '구글 허락 화면으로 이동하는 중...', email: '' });
    try { await startDriveConnect(); } catch (e) { setDriveState({ status: 'bad', msg: e?.message || '연결 실패', email: '' }); }
  };

  const checkDrive = async () => {
    setDriveState((d) => ({ ...d, status: 'checking', msg: '확인 중...' }));
    try {
      const r = await driveStatus();
      setDriveState(r.connected ? { status: 'ok', msg: '연결 확인됐습니다.', email: r.email } : { status: 'none', msg: r.configured ? '아직 연결되지 않았어요.' : '엣지 함수 비밀값(GOOGLE_CLIENT_ID/SECRET)이 아직 없어요.', email: '' });
    } catch (e) { setDriveState({ status: 'bad', msg: e?.message || '확인 실패', email: '' }); }
  };

  const disconnectDrive = async () => {
    if (!window.confirm('드라이브 연결을 끊을까요? 이후 제출되는 영상은 수파베이스 저장소(1GB)에 저장됩니다. 이미 드라이브에 있는 영상은 다시 연결하면 볼 수 있어요.')) return;
    try {
      await driveDisconnect();
      const st = await getSettings(); setCfg(st);
      setDriveState({ status: 'none', msg: '연결을 끊었습니다.', email: '' });
    } catch (e) { setDriveState({ status: 'bad', msg: e?.message || '', email: '' }); }
  };

  // 구글 허락 화면에서 돌아왔을 때
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('drive');
    if (!r) return;
    const msg = r === 'ok' ? '구글 드라이브가 연결됐습니다. 이제 학생 영상은 선생님 드라이브 "캐치볼 제출" 폴더에 저장됩니다.' : r === 'denied' ? '구글 허락을 취소했어요. 다시 "구글 드라이브 연결"을 눌러 주세요.' : '구글 드라이브 연결에 실패했어요. 다시 시도해 주세요.';
    q.delete('drive');
    window.history.replaceState(null, '', window.location.pathname + (q.toString() ? '?' + q.toString().replace('teacher=1', 'teacher') : ''));
    setShowCfg(true);
    setDriveState({ status: r === 'ok' ? 'ok' : 'bad', msg, email: '' });
    if (r === 'ok') driveStatus().then((st) => setDriveState((d) => ({ ...d, email: st.email || '' }))).catch(() => {});
  }, []);

  const removeSubmission = async (item) => {
    if (!window.confirm(`${item.student1} · ${item.student2} 제출 영상을 지울까요? (저장 공간을 비웁니다. 채점 결과는 남습니다)`)) return;
    try {
      await deleteSubmission(item);
      await refreshFromServer();
      setToast('영상을 지웠습니다.');
    } catch (e) {
      setToast(e?.message || '삭제에 실패했습니다.');
    }
  };

  // ── 오버레이 그리기 ──
  const drawOverlay = useCallback((frame, extra = {}) => {
    const canvas = overlayRef.current, video = videoRef.current;
    if (!canvas || !video || !video.videoWidth) return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const lw = Math.max(2, W / 320);

    // 바닥선
    if (extra.groundY != null) {
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.setLineDash([lw * 4, lw * 4]);
      ctx.lineWidth = lw;
      ctx.beginPath(); ctx.moveTo(0, extra.groundY * H); ctx.lineTo(W, extra.groundY * H); ctx.stroke();
      ctx.setLineDash([]);
    }
    // 최근 궤적
    if (extra.recent?.length > 1) {
      ctx.strokeStyle = 'rgba(255, 214, 0, 0.8)';
      ctx.lineWidth = lw;
      ctx.beginPath();
      extra.recent.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x * W, p.y * H); else ctx.lineTo(p.x * W, p.y * H); });
      ctx.stroke();
    }
    if (!frame) return;
    // 손목
    for (const person of frame.people || []) {
      for (const w of person.wrists || []) {
        ctx.fillStyle = 'rgba(0, 200, 255, 0.9)';
        ctx.beginPath(); ctx.arc(w.x * W, w.y * H, lw * 3, 0, Math.PI * 2); ctx.fill();
      }
    }
    // 공 색 후보 (아직 공으로 확정되지 않은 것): 작은 주황 원
    for (const c of extra.candidates || []) {
      ctx.strokeStyle = 'rgba(255,160,0,0.85)'; ctx.lineWidth = lw;
      ctx.beginPath(); ctx.arc(c.x * W, c.y * H, Math.max(lw * 2.5, (c.r || 0.005) * W * 1.6), 0, Math.PI * 2); ctx.stroke();
    }
    // 공
    if (frame.found) {
      const r = Math.max(lw * 4, (frame.r || 0.01) * W * 1.8);
      ctx.strokeStyle = '#ff3b30';
      ctx.lineWidth = lw * 1.5;
      ctx.beginPath(); ctx.arc(frame.x * W, frame.y * H, r, 0, Math.PI * 2); ctx.stroke();
    }
    // 이벤트 표시
    if (extra.event) {
      const e = extra.event;
      ctx.fillStyle = e.type === 'catch' ? 'rgba(52, 199, 89, 0.9)' : 'rgba(255, 59, 48, 0.9)';
      ctx.font = `bold ${Math.round(W / 18)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(e.type === 'catch' ? '성공!' : '실패', e.x * W, Math.max(W / 18, e.y * H - W / 30));
    }
  }, []);

  // 기준 찍기 중: 찍은 자리 표시
  useEffect(() => {
    if (status !== 'calibrate') return;
    const canvas = overlayRef.current, video = videoRef.current;
    if (!canvas || !video?.videoWidth) return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) { canvas.width = video.videoWidth; canvas.height = video.videoHeight; }
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height, lw = Math.max(2, W / 320);
    ctx.clearRect(0, 0, W, H);
    ctx.font = `bold ${Math.round(W / 40)}px sans-serif`; ctx.textAlign = 'center';
    if (calib.ball) {
      ctx.strokeStyle = '#ff3b30'; ctx.lineWidth = lw * 1.5;
      ctx.beginPath(); ctx.arc(calib.ball.x * W, calib.ball.y * H, lw * 6, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#ff3b30'; ctx.fillText('공', calib.ball.x * W, calib.ball.y * H - lw * 8);
    }
    calib.players.forEach((pl, i) => {
      ctx.strokeStyle = '#00c8ff'; ctx.lineWidth = lw * 1.5;
      ctx.beginPath(); ctx.moveTo(pl.x * W - lw * 8, pl.footY * H); ctx.lineTo(pl.x * W + lw * 8, pl.footY * H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(pl.x * W, pl.footY * H - lw * 8); ctx.lineTo(pl.x * W, pl.footY * H); ctx.stroke();
      ctx.fillStyle = '#00c8ff'; ctx.fillText(pl.name || (i === 0 ? '왼쪽 아이' : '오른쪽 아이'), pl.x * W, pl.footY * H + lw * 10);
    });
  }, [status, calib]);

  // 분석이 끝난 뒤: 영상 재생 위치에 맞춰 오버레이 표시
  useEffect(() => {
    if (status !== 'done' || !track) return;
    let raf;
    const loop = () => {
      const video = videoRef.current;
      if (video) {
        const t = video.currentTime;
        const idx = Math.min(track.length - 1, Math.max(0, Math.round(t * fpsRef.current)));
        const frame = track[idx];
        const recent = track.slice(Math.max(0, idx - 8), idx + 1).filter((f) => f.found).map((f) => ({ x: f.x, y: f.y }));
        const event = events.find((e) => Math.abs(e.t - t) < 0.35);
        drawOverlay(frame, { recent, groundY, event });
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [status, track, events, groundY, drawOverlay]);

  // ── 영상 선택 ──
  const onPickFile = (file, name) => {
    if (!file) return;
    if (abortRef.current) abortRef.current.abort();
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    if (!name) setCurrentSubmissionId(null); // 직접 고른 파일은 제출물이 아님
    setVideoUrl(URL.createObjectURL(file));
    setVideoName(name || file.name);
    setDuration(null);
    setTrack(null); setEvents([]); setGroundY(null); setFoundRatio(null);
    setErrorMsg(''); setPoseNote(''); setMaskPreview(null);
    setStatus('loading');
  };

  // 영상 메타데이터가 읽히면 '기준 찍기' 단계로 (공·아이 발을 눌러 주면 훨씬 정확해짐)
  const onLoadedMetadata = async () => {
    const video = videoRef.current;
    if (!video) return;
    await ensureDuration(video);
    setDuration(video.duration);
    if (status === 'loading') {
      const marks = pendingMarksRef.current; pendingMarksRef.current = null;
      setCalib({ ball: null, params: null, players: marks || [] }); setCalibStep(0);
      setCalibMsg(marks ? '학생이 촬영 전에 표시한 두 사람 자리(하늘색)를 불러왔어요. 공을 눌러 주거나, 바로 "채점 시작"을 누르세요.' : '');
      const t0 = Math.min(0.5, Math.max(0, video.duration - 0.1));
      setCalibTime(t0);
      video.currentTime = t0;
      setStatus('calibrate');
    }
  };

  // 기준 찍기: 화면을 누른 위치를 0~1 좌표로
  const onOverlayClick = (e) => {
    if (status !== 'calibrate') return;
    const video = videoRef.current, canvas = overlayRef.current;
    if (!video?.videoWidth || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    // object-fit: contain 으로 그려진 영상의 실제 영역 계산
    const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
    const dw = video.videoWidth * scale, dh = video.videoHeight * scale;
    const ox = (rect.width - dw) / 2, oy = (rect.height - dh) / 2;
    const nx = (e.clientX - rect.left - ox) / dw, ny = (e.clientY - rect.top - oy) / dh;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return;
    if (calibStep === 0) {
      const w = 960, h = Math.round(video.videoHeight * w / video.videoWidth);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      const params = sampleBallParams(ctx.getImageData(0, 0, w, h).data, w, h, nx, ny);
      if (!params) { setCalibMsg('그 근처에서 공 색을 못 잡았어요. 공에 더 가깝게 눌러 주세요. (공이 안 보이는 장면이면 아래 막대나 ◀ ▶ 로 장면을 옮기세요)'); return; }
      const center = params.center || { x: nx, y: ny };
      setCalib((c0) => ({ ...c0, ball: center, params }));
      setBallParams({ ...DEFAULT_BALL_PARAMS, ...params });
      // 확대경: 잡은 자리 주변을 크게 보여줘서 정말 공인지 확인할 수 있게
      const mag = document.createElement('canvas'); mag.width = 180; mag.height = 180;
      const mctx = mag.getContext('2d'); mctx.imageSmoothingEnabled = false;
      mctx.drawImage(c, Math.round(center.x * w) - 30, Math.round(center.y * h) - 30, 60, 60, 0, 0, 180, 180);
      mctx.strokeStyle = '#ff3b30'; mctx.lineWidth = 2; mctx.beginPath(); mctx.arc(90, 90, 18, 0, Math.PI * 2); mctx.stroke();
      setCalibMag(mag.toDataURL());
      const havePlayers = calib.players.length >= 2;
      setCalibMsg(`공 색을 잡았어요 (색상 ${params.sample.h}, 크기 ${params.sample.area}px). 오른쪽 확대 그림의 빨간 원 안이 공이 맞으면, ${havePlayers ? '"채점 시작"을 누르세요' : '이제 왼쪽 아이의 발을 눌러 주세요'}. 아니면 공을 다시 눌러 주세요.`);
      setCalibStep(havePlayers ? 3 : 1);
    } else if (calibStep === 1 || calibStep === 2) {
      setCalib((c0) => ({ ...c0, players: [...c0.players, { x: nx, footY: ny }] }));
      setCalibMsg(calibStep === 1 ? '이제 오른쪽 아이의 발을 눌러 주세요.' : '다 찍었어요. "채점 시작"을 눌러 주세요.');
      setCalibStep(calibStep + 1);
    }
  };

  const seekCalib = (t) => { setCalibTime(t); const v = videoRef.current; if (v) v.currentTime = t; };
  const resetCalib = () => { setCalib({ ball: null, params: null, players: [] }); setCalibStep(0); setCalibMsg(''); setCalibMag(null); setBallParams({ ...DEFAULT_BALL_PARAMS }); };
  const stepCalib = (d) => { const v = videoRef.current; if (!v) return; const t = Math.max(0, Math.min((v.duration || 0) - 0.05, (v.currentTime || 0) + d)); seekCalib(Math.round(t * 100) / 100); };
  // 공 단계에서는 다른 공을 다시 누르면 교체되도록 허용
  const redoBall = () => { setCalibStep(0); setCalibMsg('공의 한가운데를 다시 눌러 주세요.'); };
  const openCalib = () => { const v = videoRef.current; if (!v) return; if (abortRef.current) abortRef.current.abort(); v.pause(); setCalibTime(v.currentTime); setStatus('calibrate'); };

  const startAnalysis = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) { setErrorMsg('영상을 읽을 수 없습니다. 다른 형식(mp4)으로 저장해서 다시 올려 주세요.'); setStatus('error'); return; }
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setErrorMsg(''); setTrack(null); setEvents([]); setFoundRatio(null);
    video.pause();
    await ensureDuration(video);
    if (controller.signal.aborted) return;
    setDuration(video.duration);

    let pose = null;
    if (usePose) {
      setStatus('pose');
      try {
        pose = poseRef.current || (await loadPoseLandmarker({ numPoses: 2 }));
        poseRef.current = pose;
        setPoseNote('');
      } catch (e) {
        console.warn(e);
        setPoseNote('손 인식 모델을 불러오지 못해 공 궤적만으로 판정합니다. (인터넷 연결 확인)');
      }
    } else {
      setPoseNote('손 인식을 끄고 공 궤적만으로 판정합니다.');
    }
    if (controller.signal.aborted) return;

    setStatus('analyzing');
    liveRef.current = { recent: [] };
    try {
      let frameCount = 0;
      const result = await analyzeVideo(video, {
        fps,
        ballParams,
        poseLandmarker: pose,
        signal: controller.signal,
        onFrame: ({ frame, index, total, candidates }) => {
          frameCount++;
          if (frame.found) {
            liveRef.current.recent.push({ x: frame.x, y: frame.y });
            if (liveRef.current.recent.length > 8) liveRef.current.recent.shift();
          }
          drawOverlay(frame, { recent: liveRef.current.recent, candidates });
          if (index % 3 === 0 || index === total - 1) setProgress({ index: index + 1, total });
        },
      });
      if (controller.signal.aborted) return;
      const found = result.filter((f) => f.found).length;
      setFoundRatio(frameCount ? found / frameCount : 0);
      const { events: evs, groundY: g } = detectEvents(result, { minTravel, players: calib.players });
      setTrack(result); setEvents(evs); setGroundY(g);
      window.__catchballDebug = { track: result, events: evs, groundY: g, calib }; // 문제 확인용 (콘솔에서 볼 수 있음)
      setStatus('done');
      video.currentTime = 0;
    } catch (e) {
      if (e?.name === 'AbortError') { setStatus('idle'); return; }
      console.error(e);
      setErrorMsg(e?.message || '분석 중 문제가 생겼습니다.');
      setStatus('error');
    }
  };

  const cancelAnalysis = () => { abortRef.current?.abort(); setStatus('idle'); };

  // 판정 기준(최소 던지기 거리)만 바뀐 경우: 영상 다시 안 보고 바로 재계산
  const reapplyEvents = (nextMinTravel) => {
    if (!track) return;
    const { events: evs, groundY: g } = detectEvents(track, { minTravel: nextMinTravel, players: calib.players });
    setEvents(evs); setGroundY(g);
  };

  // ── 이벤트 편집 ──
  const seekTo = (t) => { const v = videoRef.current; if (v) { v.pause(); v.currentTime = Math.max(0, t); } };
  const toggleEvent = (i) => setEvents((list) => list.map((e, k) => (k === i ? { ...e, type: e.type === 'catch' ? 'drop' : 'catch', auto: false, confidence: 1, reason: '선생님이 수정' } : e)));
  const removeEvent = (i) => setEvents((list) => list.filter((_, k) => k !== i));
  const addEventNow = (type) => {
    const v = videoRef.current;
    const t = Math.round((v?.currentTime || 0) * 100) / 100;
    const idx = track ? Math.min(track.length - 1, Math.round(t * fps)) : -1;
    const f = idx >= 0 ? track[idx] : null;
    setEvents((list) => [...list, { t, x: f?.found ? f.x : 0.5, y: f?.found ? f.y : 0.4, type, confidence: 1, reason: '선생님이 직접 추가', auto: false }].sort((a, b) => a.t - b.t));
  };

  // ── 공 색 확인 ──
  const checkBallColor = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) { setToast('먼저 영상을 올려 주세요.'); return; }
    const { canvas, img, ball, width, height } = previewMask(video, ballParams);
    const ctx = canvas.getContext('2d');
    // 공 색으로 잡힌 픽셀을 빨갛게
    const out = ctx.createImageData(width, height);
    for (let i = 0; i < width * height; i++) {
      const j = i * 4;
      const r = img.data[j], g = img.data[j + 1], b = img.data[j + 2];
      const gray = (r + g + b) / 3 * 0.5;
      out.data[j] = gray; out.data[j + 1] = gray; out.data[j + 2] = gray; out.data[j + 3] = 255;
    }
    // 공 색으로 잡힌 픽셀을 빨갛게 (detectBall 내부와 같은 기준)
    const mask = makeColorMask(img.data, width, height, ballParams);
    for (let i = 0; i < mask.length; i++) if (mask[i]) { const j = i * 4; out.data[j] = 255; out.data[j + 1] = 40; out.data[j + 2] = 40; }
    ctx.putImageData(out, 0, 0);
    if (ball) {
      ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(ball.x * width, ball.y * height, Math.max(8, ball.r * width * 2), 0, Math.PI * 2); ctx.stroke();
    }
    setMaskPreview({ url: canvas.toDataURL('image/png'), found: !!ball });
  };

  // ── 저장 ──
  const [saving, setSaving] = useState(false);
  const saveRecord = async () => {
    if (!info.student1.trim() || !info.student2.trim()) { setToast('학생 두 명의 이름(또는 번호)을 적어 주세요.'); return; }
    const record = {
      date: info.date,
      className: info.className.trim(),
      student1: info.student1.trim(),
      student2: info.student2.trim(),
      memo: info.memo.trim(),
      success: stats.success,
      fail: stats.fail,
      bestStreak: stats.bestStreak,
      duration: duration ? Math.round(duration) : null,
      videoName,
      submissionId: currentSubmissionId,
      events,
    };
    addRecord(record);
    setRecords(loadRecords());
    if (apiReady) {
      setSaving(true);
      try {
        await saveResult(record);
        await refreshFromServer();
        setToast('서버에 저장했습니다.');
      } catch (e) {
        setToast('이 기기에는 저장했지만 서버 저장은 실패했습니다: ' + (e?.message || ''));
      } finally {
        setSaving(false);
      }
    } else {
      setToast('기록을 저장했습니다.');
    }
    setInfo((v) => ({ ...v, student1: '', student2: '', memo: '' }));
    setCurrentSubmissionId(null);
  };

  const onDeleteRecord = (id) => {
    if (!window.confirm('이 기록을 지울까요?')) return;
    setRecords(deleteRecord(id));
  };

  const busy = status === 'loading' || status === 'pose' || status === 'analyzing';
  const roundList = [...new Set([...(cfg?.rounds || []), ...submissions.map((x) => x.round), ...sheetResults.map((x) => x.round).filter(Boolean)])];
  const inRound = (x) => roundFilter === '전체' || (x.round || DEFAULT_ROUND) === roundFilter;
  const subClasses = [...new Set([...(cfg?.classes || []).map((c) => c.name), ...submissions.map((x) => x.className)])].filter((cn) => submissions.some((x) => x.className === cn));
  const curClassFilter = classFilter === '전체' || subClasses.includes(classFilter) ? classFilter : '전체';
  // 반별로 묶어서(반 이름 순), 그 안에서는 최근 제출이 위로
  const reviewCount = submissions.filter((x) => x.reviewFlag).length;
  const shownSubs = submissions.filter(inRound).filter((x) => curClassFilter === '전체' || x.className === curClassFilter).filter((x) => !(reviewOnly && reviewCount > 0) || x.reviewFlag)
    .map((x, i) => ({ x, i })).sort((a, b) => a.x.className.localeCompare(b.x.className, 'ko', { numeric: true }) || a.i - b.i).map((o) => o.x);
  const shownResults = sheetResults.filter(inRound);
  const genderOf = (className, name) => cfg?.classes?.find((c) => c.name === className)?.genders?.[name] || '';
  const scoreOf = (className, name, round) => scores.find((x) => x.className === className && x.student === name && x.round === round) || null;
  const rules = cfg?.scoreRules || {};
  // 채점 중인 영상 다음으로 넘어갈 영상: 목록에서 아래쪽의 미채점 → 없으면 위쪽의 미채점
  const isGraded = (it) => it.status === '채점완료' || [it.student1, it.student2].every((n) => scoreOf(it.className, n, it.round));
  const nextUngraded = (cur) => {
    const i = shownSubs.findIndex((x) => x.id === cur.id);
    const rest = [...shownSubs.slice(i + 1), ...shownSubs.slice(0, Math.max(0, i))];
    return rest.find((x) => !isGraded(x)) || null;
  };
  const gradingNext = grading ? nextUngraded(grading) : null;
  // 채점판: 명렬표에서 바로 채점. 누른 순서대로 저장하고 화면에는 바로 반영
  const boardRounds = cfg?.rounds?.length ? cfg.rounds : [DEFAULT_ROUND];
  const setScore = (row) => {
    setScores((list) => {
      const i = list.findIndex((x) => x.className === row.className && x.student === row.student && x.round === row.round);
      const next = { id: i >= 0 ? list[i].id : `local-${row.className}-${row.student}-${row.round}`, memo: '', submissionId: i >= 0 ? list[i].submissionId : null, ...row };
      return i >= 0 ? list.map((x, k) => (k === i ? next : x)) : [...list, next];
    });
    setScoreSaving(true);
    scoreQueue.current = scoreQueue.current.then(() => saveScores(null, [row])).catch((e) => { setToast('점수 저장 실패: ' + (e?.message || '') + ' 새로고침 후 다시 해 주세요.'); });
    const mine = scoreQueue.current;
    mine.then(() => { if (scoreQueue.current === mine) setScoreSaving(false); });
  };
  // 회차를 잘못 골라 낸 영상 옮기기 (채점 화면에서)
  // 확인 필요 표시·메모: 화면에 바로 반영하고 서버에 저장
  const markReview = async (item, flag, note) => {
    await setReview(item.id, flag, note);
    const patch = { reviewFlag: !!flag, reviewNote: (note || '').trim() };
    setSubmissions((list) => list.map((x) => (x.id === item.id ? { ...x, ...patch } : x)));
    setGrading((g) => (g && g.id === item.id ? { ...g, ...patch } : g));
  };
  const moveRound = async (item, target) => {
    const r = await moveSubmissionRound(item, target, { driveRootId: cfg?.driveRootId || '' });
    await refreshFromServer();
    setGrading((g) => (g && g.id === item.id ? { ...g, round: r.newRound } : g));
    setToast(r.note || `"${r.newRound}"(으)로 옮겼습니다.${r.movedScores ? ` 채점해 둔 점수 ${r.movedScores}건도 함께 옮겼습니다.` : ''}`);
  };
  const exportScores = () => {
    const classNames = [...new Set([...(cfg?.classes || []).map((c) => c.name), ...scores.map((x) => x.className)])].filter(Boolean);
    const sheets = classNames.map((cn) => {
      const cls = cfg?.classes?.find((c) => c.name === cn);
      const names = [...new Set([...(cls?.students || []), ...scores.filter((x) => x.className === cn && x.round !== PARTICIPATION_ROUND).map((x) => x.student)])];
      return {
        name: cn,
        rows: names.map((name) => {
          const st = studentStatus({ className: cn, name, gender: cls?.genders?.[name] || '', rounds: boardRounds, rules, scores, submissions });
          const o = { 번호: cls?.numbers?.[name] ?? '', 이름: name, 성별: st.gender };
          st.rounds.forEach((c) => { o[`${c.round} 개수`] = c.count ?? ''; o[`${c.round} 기준`] = c.max ?? ''; o[`${c.round} 성공`] = c.done ? 'O' : ''; });
          o['성공 영상'] = st.successes; o['참여'] = st.participated ? '참여' : '미참여'; o['성취도'] = st.grade.level; o['배점'] = st.grade.points;
          return o;
        }),
      };
    }).filter((sh) => sh.rows.length);
    if (!sheets.length) { setToast('명렬표가 없습니다.'); return; }
    exportSheetsToExcel(sheets, '캐치볼_점수표');
  };

  const roundTabs = roundList.length > 1 && (
    <div className="cb-round-tabs">
      {['전체', ...roundList].map((r) => <button key={r} type="button" className={roundFilter === r ? 'on' : ''} onClick={() => setRoundFilter(r)}>{r}{r !== '전체' ? ` (${submissions.filter((x) => x.round === r).length})` : ''}</button>)}
    </div>
  );
  const pct = progress.total ? Math.round((progress.index / progress.total) * 100) : 0;

  return (
    <div className="cb-app">
      <header className="cb-header">
        <h1>⚾ 캐치볼 영상 평가 <span className="cb-sub">선생님</span></h1>
        <p>학생이 제출한 영상 목록에서 "채점"을 누르면 영상을 보면서 성공 개수를 체크하고, 점수표에 모입니다. 공과 손을 자동으로 찾아 세는 "자동 분석"은 참고용입니다.</p>
      </header>

      {/* 0. 선생님 로그인 */}
      <section className="cb-card cb-login">
        {loginState === 'checking' && <p className="cb-note">로그인 상태 확인 중...</p>}
        {loginState === 'in' && teacher && (
          <div className="cb-row" style={{ margin: 0, alignItems: 'center' }}>
            <span>👩‍🏫 <b>{teacher.username}</b> 선생님으로 로그인됨 · 제출된 영상과 채점 결과가 서버에 저장됩니다</span>
            <button type="button" className="cb-btn ghost" style={{ marginLeft: 'auto' }} onClick={doLogout}>로그아웃</button>
          </div>
        )}
        {(loginState === 'out' || loginState === 'busy') && (
          <>
            <h2>{signupMode ? '선생님 계정 만들기' : '선생님 로그인'} <span className="cb-sub">{signupMode ? '처음 한 번만. 첫 선생님은 가입 코드 없이, 그 다음부터는 가입 코드가 필요해요' : '로그인하면 학생이 올린 영상을 보고 결과를 서버에 저장할 수 있어요'}</span></h2>
            <div className="cb-grid">
              <label>아이디<input autoComplete="username" value={loginDraft.username} onChange={(e) => setLoginDraft({ ...loginDraft, username: e.target.value })} /></label>
              <label>비밀번호<input type="password" autoComplete={signupMode ? 'new-password' : 'current-password'} value={loginDraft.password} onChange={(e) => setLoginDraft({ ...loginDraft, password: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') doLogin(); }} /></label>
              {signupMode && <label>가입 코드 <span className="cb-sub">(첫 선생님은 비워 두세요)</span><input value={loginDraft.code} onChange={(e) => setLoginDraft({ ...loginDraft, code: e.target.value })} /></label>}
            </div>
            <div className="cb-row">
              <button type="button" className="cb-btn" onClick={doLogin} disabled={loginState === 'busy'}>{loginState === 'busy' ? '확인 중...' : signupMode ? '계정 만들기' : '로그인'}</button>
              <button type="button" className="cb-btn ghost" onClick={() => { setSignupMode((v) => !v); setLoginMsg(''); }}>{signupMode ? '이미 계정이 있어요' : '계정 만들기'}</button>
            </div>
            <p className="cb-note">로그인 없이도 이 기기에서 영상을 올려 채점하고 기록할 수 있어요.</p>
            {loginMsg && <p className="cb-error">{loginMsg}</p>}
          </>
        )}
      </section>

      {grading && (
        <section className="cb-card">
          <Grade key={`${grading.id}|${grading.round}`} submission={grading} rules={rules} genderOf={genderOf} scores={scores} scoresReady={scoresReady}
            rounds={boardRounds} onMoveRound={(target) => moveRound(grading, target)} onReview={(flag, note) => markReview(grading, flag, note)}
            onClose={() => setGrading(null)} onSaved={() => refreshFromServer().catch(() => {})}
            onNext={gradingNext ? () => setGrading(gradingNext) : null} />
        </section>
      )}

      {/* 1. 학생 정보 */}
      <section className="cb-card cb-auto">
        <h2>🤖 자동 분석 (참고용) <span className="cb-sub">공과 손을 자동으로 찾아 세어 봅니다. 채점은 위의 채점표에서 하세요</span></h2>
        <div className="cb-grid">
          <label>평가일<input type="date" value={info.date} onChange={(e) => setInfo({ ...info, date: e.target.value })} /></label>
          <label>반<input placeholder="예: 1학년 3반" value={info.className} onChange={(e) => setInfo({ ...info, className: e.target.value })} /></label>
          <label>학생 1<input placeholder="이름 또는 번호" value={info.student1} onChange={(e) => setInfo({ ...info, student1: e.target.value })} /></label>
          <label>학생 2<input placeholder="이름 또는 번호" value={info.student2} onChange={(e) => setInfo({ ...info, student2: e.target.value })} /></label>
        </div>
      </section>

      {/* 2. 영상 */}
      <section className="cb-card cb-auto" id="cb-auto-video">
        <h2>2. 영상 올리기 <span className="cb-sub">올리면 바로 채점이 시작됩니다</span></h2>
        <label
          className={`cb-drop ${busy ? 'is-busy' : ''}`}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); onPickFile(e.dataTransfer.files?.[0]); }}
        >
          <input type="file" accept="video/*" onChange={(e) => onPickFile(e.target.files?.[0])} disabled={busy} />
          <span>{videoName ? `📼 ${videoName}` : '여기를 눌러 영상을 고르거나, 파일을 끌어다 놓으세요'}</span>
          <small>휴대폰으로 찍은 mp4/mov 그대로 올리면 됩니다. 1분 영상 기준 1~3분 걸립니다.</small>
        </label>

        {videoUrl && (
          <div className="cb-video-wrap">
            <video ref={videoRef} src={videoUrl} controls={status === 'done'} playsInline muted preload="auto" onLoadedMetadata={onLoadedMetadata} onError={() => { setErrorMsg('이 영상은 브라우저가 재생하지 못합니다. mp4(H.264)로 변환해서 다시 올려 주세요.'); setStatus('error'); }} />
            <canvas ref={overlayRef} className={`cb-overlay ${status === 'calibrate' ? 'clickable' : ''}`} onClick={onOverlayClick} />
            {busy && (
              <div className="cb-progress">
                <div className="cb-progress-bar"><div style={{ width: `${status === 'analyzing' ? pct : 0}%` }} /></div>
                <div className="cb-progress-text">
                  {status === 'loading' && '영상을 읽는 중...'}
                  {status === 'pose' && '손 인식 모델을 준비하는 중... (처음 한 번만 몇 초 걸립니다)'}
                  {status === 'analyzing' && `채점 중 ${pct}% (${progress.index}/${progress.total}장) · 주황 원 = 공 색 후보, 빨간 원 = 날아간 것이 확인된 공`}
                </div>
                <button type="button" className="cb-btn ghost" onClick={cancelAnalysis}>취소</button>
              </div>
            )}
          </div>
        )}
        {status === 'calibrate' && (
              <div className="cb-calib">
                <div className="cb-calib-steps">
                  <span className={calibStep === 0 ? 'on' : calibStep > 0 ? 'ok' : ''}>① 공 누르기</span>
                  <span className={calibStep === 1 ? 'on' : calibStep > 1 ? 'ok' : ''}>② 왼쪽 아이 발</span>
                  <span className={calibStep === 2 ? 'on' : calibStep > 2 ? 'ok' : ''}>③ 오른쪽 아이 발</span>
                </div>
                <div className="cb-calib-body">
                  <div className="cb-calib-msg">{calibMsg || '영상 위에서 공을 눌러 주세요. 날아가는 공처럼 작아도 근처를 누르면 가장 가까운 공 색 자리로 맞춰 잡습니다. 공이 안 보이면 아래 막대나 ◀ ▶ 로 장면을 옮기세요.'}</div>
                  {calibMag && <img className="cb-calib-mag" src={calibMag} alt="공을 잡은 자리 확대" />}
                </div>
                <div className="cb-row" style={{ margin: 0, alignItems: 'center' }}>
                  <button type="button" className="cb-btn ghost" onClick={() => stepCalib(-1 / 15)}>◀ 한 장 앞</button>
                  <input type="range" min="0" max={Math.max(0.1, (duration || 1) - 0.05)} step="0.05" value={calibTime} onChange={(e) => seekCalib(Number(e.target.value))} aria-label="장면 고르기" style={{ flex: 1, minWidth: 120 }} />
                  <button type="button" className="cb-btn ghost" onClick={() => stepCalib(1 / 15)}>한 장 뒤 ▶</button>
                  <span className="cb-sub">{fmtTime(calibTime)}</span>
                </div>
                <div className="cb-row" style={{ margin: 0 }}>
                  <button type="button" className="cb-btn" onClick={startAnalysis}>{calibStep === 0 && calib.players.length < 2 ? '찍지 않고 자동으로 채점 시작' : '채점 시작'}</button>
                  {calibStep === 0 && <button type="button" className="cb-btn ghost" onClick={() => { setCalibStep(1); setCalibMsg('공은 자동으로 찾습니다. 왼쪽 아이의 발을 눌러 주세요.'); }}>공은 건너뛰고 아이만 찍기</button>}
                  {calibStep > 0 && <button type="button" className="cb-btn ghost" onClick={redoBall}>공 다시 찍기</button>}
                  <button type="button" className="cb-btn ghost" onClick={resetCalib} disabled={calibStep === 0}>다시 찍기</button>
                </div>
              </div>
            )}
        {poseNote && <p className="cb-note">ℹ️ {poseNote}</p>}
        {errorMsg && <p className="cb-error">⚠️ {errorMsg}</p>}
        {status === 'done' && foundRatio != null && foundRatio < 0.3 && (
          <p className="cb-warn">⚠️ 전체 장면의 {Math.round(foundRatio * 100)}%에서만 공을 찾았습니다. 아래 "설정"에서 <b>공 색 확인</b>을 눌러 공이 빨갛게 표시되는지 보고, 색 범위를 조정한 뒤 다시 채점해 보세요.</p>
        )}

        <button type="button" className="cb-link" onClick={() => setShowSettings((v) => !v)}>{showSettings ? '▲ 설정 닫기' : '▼ 설정 (공 색, 인식 세기, 판정 기준)'}</button>
        {showSettings && (
          <div className="cb-settings">
            <label>분석 속도
              <select value={fps} onChange={(e) => setFps(Number(e.target.value))}>{FPS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
            </label>
            <label className="cb-check"><input type="checkbox" checked={usePose} onChange={(e) => setUsePose(e.target.checked)} /> 손 인식 사용 (끄면 빨라지지만 공 궤적만으로 판정)</label>
            <div className="cb-slider-group">
              <div className="cb-slider-title">공 색 범위 <small>(노란색 기본값: 색상 38~72)</small></div>
              <label>색상 최소 {ballParams.hueMin}<input type="range" min="0" max="360" value={ballParams.hueMin} onChange={(e) => setBallParams({ ...ballParams, hueMin: Number(e.target.value) })} /></label>
              <label>색상 최대 {ballParams.hueMax}<input type="range" min="0" max="360" value={ballParams.hueMax} onChange={(e) => setBallParams({ ...ballParams, hueMax: Number(e.target.value) })} /></label>
              <label>선명함 최소 {Math.round(ballParams.satMin * 100)}%<input type="range" min="0" max="100" value={Math.round(ballParams.satMin * 100)} onChange={(e) => setBallParams({ ...ballParams, satMin: Number(e.target.value) / 100 })} /></label>
              <label>밝기 최소 {Math.round(ballParams.valMin * 100)}%<input type="range" min="0" max="100" value={Math.round(ballParams.valMin * 100)} onChange={(e) => setBallParams({ ...ballParams, valMin: Number(e.target.value) / 100 })} /></label>
              <div className="cb-row">
                <button type="button" className="cb-btn ghost" onClick={checkBallColor} disabled={!videoUrl || busy}>지금 장면에서 공 색 확인</button>
                <button type="button" className="cb-btn ghost" onClick={() => setBallParams({ ...DEFAULT_BALL_PARAMS })}>노란색 기본값</button>
              </div>
              {maskPreview && (
                <div className="cb-mask">
                  <img src={maskPreview.url} alt="공 색으로 잡힌 부분" />
                  <small>{maskPreview.found ? '✅ 빨간 부분 중 하늘색 동그라미가 공으로 선택되었습니다. 공만 빨갛게 보이면 좋습니다.' : '❌ 이 장면에서 공을 못 찾았습니다. 공이 보이는 장면으로 옮기거나 색 범위를 넓혀 보세요.'}</small>
                </div>
              )}
            </div>
            <div className="cb-slider-group">
              <div className="cb-slider-title">판정 기준</div>
              <label>최소 던지기 거리 (화면 너비의 {Math.round(minTravel * 100)}%)
                <input type="range" min="4" max="40" value={Math.round(minTravel * 100)} onChange={(e) => { const v = Number(e.target.value) / 100; setMinTravel(v); reapplyEvents(v); }} />
                <small>두 아이가 화면에서 멀리 떨어져 있으면 높이고, 가까우면 낮추세요. 영상 분석 없이 바로 다시 계산됩니다.</small>
              </label>
            </div>
            <div className="cb-row">
              <button type="button" className="cb-btn" onClick={startAnalysis} disabled={!videoUrl || busy}>바뀐 설정으로 다시 채점</button>
              <button type="button" className="cb-btn ghost" onClick={openCalib} disabled={!videoUrl || busy}>공·아이 위치 다시 찍기</button>
            </div>

          </div>
        )}
      </section>

      {/* 제출된 영상 (로그인 시) */}
      {apiReady && (
        <section className="cb-card">
          <h2>📥 학생이 제출한 영상 <span className="cb-sub">{submissions.length}건 · "채점"을 누르면 영상을 보며 직접 채점합니다</span>
            <button type="button" className="cb-link" style={{ padding: 0, marginLeft: 'auto' }} onClick={() => refreshFromServer().catch((e) => setToast(e?.message || '새로고침 실패'))}>새로고침</button>
          </h2>
          {roundTabs}
          {reviewCount > 0 && (
            <div className="cb-round-tabs">
              <button type="button" className={`cb-review-tab ${reviewOnly ? 'on' : ''}`} onClick={() => setReviewOnly((v) => !v)}>🚩 확인 필요만 보기 ({reviewCount})</button>
            </div>
          )}
          {subClasses.length > 1 && (
            <div className="cb-round-tabs">
              {['전체', ...subClasses].map((cn) => <button key={cn} type="button" className={curClassFilter === cn ? 'on' : ''} onClick={() => setClassFilter(cn)}>{cn}{cn !== '전체' ? ` (${submissions.filter(inRound).filter((x) => x.className === cn).length})` : ''}</button>)}
            </div>
          )}
          {submissions.length === 0 ? (
            <p className="cb-note">아직 제출된 영상이 없습니다. 학생 제출 페이지 주소를 학생들에게 보내 주세요: <code>{new URL('./', window.location.href).toString()}</code> (학생은 같은 주소에서 "학생 제출" 화면을 씁니다)</p>
          ) : (
            <ul className="cb-sub-list">
              {shownSubs.length === 0 && <p className="cb-note">여기에 해당하는 제출 영상이 없습니다.</p>}
              {shownSubs.map((it, idx) => (
                <Fragment key={it.id}>
                {curClassFilter === '전체' && subClasses.length > 1 && (idx === 0 || shownSubs[idx - 1].className !== it.className) && (
                  <li className="cb-group">{it.className} <span className="cb-sub">{shownSubs.filter((x) => x.className === it.className).length}건 · 미채점 {shownSubs.filter((x) => x.className === it.className && !isGraded(x)).length}건</span></li>
                )}
                <li className={isGraded(it) ? 'graded' : ''}>
                  <div>
                    <div><b>{it.student1} · {it.student2}</b> <span className="cb-sub">{it.className}</span>
                      <span className="cb-pill round">{it.round}</span><span className={`cb-pill ${isGraded(it) ? 'done' : ''}`}>{it.status === '채점완료' ? '채점완료' : isGraded(it) ? '점수 있음' : '미채점'}</span>{it.reviewFlag && <span className="cb-pill review">🚩 확인 필요</span>}</div>
                    {(it.reviewFlag || it.reviewNote) && <div className="meta cb-review-note">📝 {it.reviewNote || '(메모 없음)'}</div>}
                    <div className="meta">{it.date} · {it.sizeMb}MB{it.durationSec ? ` · ${fmtTime(it.durationSec)}` : ''}{it.playerMarks?.length === 2 ? ' · 학생 자리 표시됨' : ''}{it.autoSuccess != null ? ` · 촬영 중 자동 카운트: 성공 ${it.autoSuccess} · 실패 ${it.autoFail}` : ''}{it.driveLink ? <> · <a href={it.driveLink} target="_blank" rel="noreferrer">드라이브에서 보기</a></> : ''}</div>
                    {[it.student1, it.student2].some((n) => scoreOf(it.className, n, it.round)) && (
                      <div className="meta">{[it.student1, it.student2].map((n) => { const sc = scoreOf(it.className, n, it.round); const mx = sc ? (maxFor(rules, it.round, sc.gender || genderOf(it.className, n)) ?? sc.max) : null; return sc ? <span key={n} className={`cb-score-chip ${sc.count >= mx ? 'full' : ''}`}>{n} {sc.count}/{mx}{sc.count >= mx ? ' 성공' : ''}</span> : <span key={n} className="cb-score-chip">{n} -</span>; })}</div>
                    )}
                  </div>
                  <div className="cb-row" style={{ margin: 0 }}>
                    <button type="button" className="cb-btn" onClick={() => setGrading(it)} disabled={busy}>{isGraded(it) ? '다시 보기' : '채점'}</button>
                    <button type="button" className="cb-btn ghost" onClick={() => gradeSubmission(it)} disabled={busy || fetchingId != null} title="공과 손을 자동으로 찾아 세어 보기 (참고용)">{fetchingId === it.id ? (fetchPct != null ? `가져오는 중 ${fetchPct}%` : '가져오는 중...') : '자동 분석'}</button>
                    <button type="button" className="cb-btn ghost" onClick={() => setLabeling(it)} disabled={busy} title="학습 자료 만들기">{labelCounts[it.id]?.n ? `공 표시 ${labelCounts[it.id].n}장면` : '공 표시'}</button>
                    <button type="button" className={`cb-btn ghost cb-flag-btn ${it.reviewFlag ? 'on' : ''}`} title="확인 필요 표시·메모 쓰기" aria-expanded={memoOpenId === it.id} onClick={() => setMemoOpenId((v) => (v === it.id ? null : it.id))}>🚩</button>
                    <button type="button" className="cb-x" title="영상 지우기" onClick={() => removeSubmission(it)}>✕</button>
                  </div>
                  {memoOpenId === it.id && (
                    <div className="cb-memo-row">
                      <ReviewMemo flag={it.reviewFlag} note={it.reviewNote} autoFocus onSave={(flag, note) => markReview(it, flag, note)} onClose={() => setMemoOpenId(null)} />
                    </div>
                  )}
                </li>
                </Fragment>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 채점판 (로그인 시): 명렬표에서 바로 채점 */}
      {apiReady && (
        <section className="cb-card">
          <h2>📊 반별 채점표 <span className="cb-sub">명렬표에서 바로 체크 · 성취도 자동 계산</span>
            <button type="button" className="cb-link" style={{ padding: 0, marginLeft: 'auto' }} onClick={exportScores}>📥 엑셀로 내려받기</button>
          </h2>
          <ScoreBoard classes={cfg?.classes || []} rounds={boardRounds} rules={rules} scores={scores} submissions={submissions}
            ready={scoresReady} saving={scoreSaving} onSet={setScore} onOpenVideo={(sub) => setGrading(sub)} onExport={exportScores} />
        </section>
      )}

      {/* 제출 설정 (로그인 시) */}
      {apiReady && (
        <section className="cb-card">
          <h2>⚙️ 제출 설정 <span className="cb-sub">명렬표 · 촬영 안내 · 촬영 시간 · 영상 저장 위치</span>
            <button type="button" className="cb-link" style={{ padding: 0, marginLeft: 'auto' }} onClick={() => setShowCfg((v) => !v)}>{showCfg ? '닫기' : '열기'}</button>
          </h2>
          {!cfg && <p className="cb-warn">⚠️ 설정을 읽지 못했습니다. 수파베이스 SQL Editor 에서 <code>supabase/catchball_v2.sql</code> 을 실행했는지 확인해 주세요.</p>}
          {cfg && !showCfg && (
            <p className="cb-note">받는 회차: <b>{cfg.rounds.join(' · ')}</b> · 명렬표 {cfg.classes.length}개 반 · 촬영 최대 {cfg.maxSeconds}초 · 다시 제출 {cfg.allowResubmit ? '허용' : '막음'} · 영상 저장: {cfg.driveOn ? <span className="cb-drive-status ok">구글 드라이브{cfg.driveEmail ? ` (${cfg.driveEmail})` : ''}</span> : <span className="cb-drive-status">수파베이스 (1GB)</span>}</p>
          )}
          {cfg && showCfg && (
            <div className="cb-settings">
              <div className="cb-grid">
                <label>평가 회차 <span className="cb-sub">한 줄에 하나. 여기 적힌 회차가 학생 화면에 모두 보이고, 학생이 골라서 냅니다. 받지 않을 회차는 줄을 지우세요. 회차마다 드라이브 폴더가 따로 생깁니다(캐치볼 제출 › 회차 › 반 › 날짜)</span>
                  <textarea style={{ minHeight: 70 }} value={cfgDraft.roundsText} onChange={(e) => setCfgDraft({ ...cfgDraft, roundsText: e.target.value })} placeholder={'수행평가 1\n수행평가 2'} />
                </label>
              </div>
              <div className="cb-slider-group">
                <div className="cb-slider-title">성공 기준 <small>(이 개수를 다 채우면 그 회차 성공. 채점 화면의 체크 칸 수가 됩니다)</small></div>
                <div className="cb-rule-grid">
                  {[...new Set(cfgDraft.roundsText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean))].map((r) => {
                    const cur = cfgDraft.rules?.[r] || { 남: 10, 여: 5 };
                    const setRule = (g, v) => setCfgDraft({ ...cfgDraft, rules: { ...cfgDraft.rules, [r]: { ...cur, [g]: Math.max(1, Math.min(100, Number(v) || 1)) } } });
                    return (
                      <div key={r}><b>{r}</b>
                        <span>남 <input type="number" min="1" max="100" value={cur.남} onChange={(e) => setRule('남', e.target.value)} aria-label={`${r} 남자 만점`} />개</span>
                        <span>여 <input type="number" min="1" max="100" value={cur.여} onChange={(e) => setRule('여', e.target.value)} aria-label={`${r} 여자 만점`} />개</span>
                      </div>
                    );
                  })}
                </div>
              </div>
              <label>명렬표 <span className="cb-sub">엑셀 명렬표(학년·반·번호·성명·성별)를 그대로 복사해 붙여 넣으면 자동으로 바뀝니다. 직접 적을 때는 번호.이름(성별) 꼴로. 예: 1.김민수(남), 2.이영희(여). 반 이름 줄("1학년 3반") 다음 줄에 이름들을 쉼표나 띄어쓰기로. 학생은 여기서 골라 제출합니다. 비워 두면 이름을 직접 적습니다.</span>
                <textarea value={cfgDraft.roster} onChange={(e) => { const conv = rosterFromTable(e.target.value); if (conv) setCfgMsg('엑셀 표를 명렬표 형식으로 바꿨습니다. 아래 인원을 확인하고 "설정 저장"을 누르세요.'); setCfgDraft({ ...cfgDraft, roster: conv || e.target.value }); }} placeholder={'1학년 3반\n김민수, 이영희, 박지훈\n1학년 4반\n...'} />
              </label>
              <p className="cb-note" style={{ margin: 0 }}>지금 글로 읽히는 명렬표: {parseRoster(cfgDraft.roster).map((c) => { const g = Object.values(c.genders); return `${c.name} ${c.students.length}명${g.length ? `(남 ${g.filter((x) => x === '남').length}·여 ${g.filter((x) => x === '여').length})` : ''}`; }).join(' · ') || '(없음)'}</p>
              <label>촬영 안내 <span className="cb-sub">학생 화면 맨 위에 보입니다. 비워 두면 기본 안내.</span>
                <textarea style={{ minHeight: 70 }} value={cfgDraft.guideText} onChange={(e) => setCfgDraft({ ...cfgDraft, guideText: e.target.value })} placeholder={DEFAULT_GUIDE} />
              </label>
              <div className="cb-grid">
                <label>촬영 최대 시간 (초)<input type="number" min="10" max="600" value={cfgDraft.maxSeconds} onChange={(e) => setCfgDraft({ ...cfgDraft, maxSeconds: e.target.value })} /></label>
                <label className="cb-check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={cfgDraft.allowResubmit} onChange={(e) => setCfgDraft({ ...cfgDraft, allowResubmit: e.target.checked })} /> 같은 팀이 같은 날 다시 제출할 수 있게</label>
              </div>
              <div className="cb-row" style={{ margin: 0, alignItems: 'center' }}>
                <button type="button" className="cb-btn" onClick={saveCfg} disabled={cfgBusy}>{cfgBusy ? '저장 중...' : '설정 저장'}</button>
                {cfgMsg && <span className="cb-sub">{cfgMsg}</span>}
              </div>

              <div className="cb-slider-group">
                <div className="cb-slider-title">영상 저장 위치: 구글 드라이브 {driveState.status === 'ok' && <span className="cb-drive-status ok">연결됨{driveState.email ? ` · ${driveState.email}` : ''}</span>}</div>
                <p className="cb-note" style={{ margin: 0 }}>"구글 드라이브 연결"을 누르고 선생님 구글 계정으로 허락하면, 학생이 올린 영상이 선생님 드라이브의 "캐치볼 제출 › 반 › 날짜" 폴더에 저장됩니다. 학생은 구글 로그인이 필요 없습니다. 이 앱이 만든 파일만 다룰 수 있고 드라이브의 다른 파일은 보지 않습니다. 연결 전에는 수파베이스 저장소(1GB)에 저장됩니다.</p>
                <div className="cb-row" style={{ margin: 0, alignItems: 'center' }}>
                  <button type="button" className="cb-btn" onClick={connectDrive} disabled={driveState.status === 'checking'}>{driveState.status === 'ok' ? '다른 계정으로 다시 연결' : '구글 드라이브 연결'}</button>
                  <button type="button" className="cb-btn ghost" onClick={checkDrive} disabled={driveState.status === 'checking'}>연결 확인</button>
                  {cfg.driveOn && <button type="button" className="cb-btn ghost" onClick={disconnectDrive}>연결 끊기</button>}
                  {driveState.msg && <span className={`cb-sub ${driveState.status === 'bad' ? 'cb-error' : ''}`} style={{ margin: 0 }}>{driveState.msg}</span>}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {labeling && (
        <section className="cb-card">
          <Label submission={labeling} onClose={() => setLabeling(null)} onSaved={() => refreshFromServer().catch(() => {})} />
        </section>
      )}

      {/* 3. 결과 */}
      {status === 'done' && (
        <section className="cb-card cb-auto">
          <h2>3. 채점 결과 <span className="cb-sub">틀린 곳은 눌러서 바로 고칠 수 있어요</span></h2>
          <div className="cb-stats">
            <div className="cb-stat ok"><b>{stats.success}</b><span>성공</span></div>
            <div className="cb-stat bad"><b>{stats.fail}</b><span>실패</span></div>
            <div className="cb-stat"><b>{stats.bestStreak}</b><span>최대 연속</span></div>
            <div className="cb-stat"><b>{stats.total ? Math.round((stats.success / stats.total) * 100) : 0}%</b><span>성공률</span></div>
          </div>
          <div className="cb-row">
            <button type="button" className="cb-btn ok" onClick={() => addEventNow('catch')}>+ 지금 장면에 성공 추가</button>
            <button type="button" className="cb-btn bad" onClick={() => addEventNow('drop')}>+ 지금 장면에 실패 추가</button>
          </div>
          {events.length === 0 ? (
            <p className="cb-note">캐치가 하나도 잡히지 않았습니다. 영상을 재생하면서 위 버튼으로 직접 넣거나, 설정에서 공 색을 확인해 주세요.</p>
          ) : (
            <ol className="cb-events">
              {events.map((e, i) => (
                <li key={`${e.t}-${i}`} className={e.type}>
                  <button type="button" className="cb-time" onClick={() => seekTo(e.t)} title="이 장면 보기">▶ {fmtTime(e.t)}</button>
                  <button type="button" className={`cb-badge ${e.type}`} onClick={() => toggleEvent(i)} title="눌러서 성공/실패 바꾸기">{e.type === 'catch' ? '성공' : '실패'}</button>
                  <span className="cb-reason">{e.reason}{e.auto && e.confidence != null ? ` · 확신 ${Math.round(e.confidence * 100)}%` : ''}</span>
                  <button type="button" className="cb-x" onClick={() => removeEvent(i)} title="지우기">✕</button>
                </li>
              ))}
            </ol>
          )}
          <label className="cb-memo">비고<input placeholder="예: 바람이 많이 불었음" value={info.memo} onChange={(e) => setInfo({ ...info, memo: e.target.value })} /></label>
          <button type="button" className="cb-btn big" onClick={saveRecord} disabled={saving}>{saving ? '저장 중...' : apiReady ? '이 결과 서버에 저장하기' : '이 결과 저장하기'}</button>
        </section>
      )}

      {/* 4. 기록 */}
      <section className="cb-card cb-auto">
        <h2>4. 저장된 기록 <span className="cb-sub">{apiReady ? '서버에 저장된 채점 결과' : '이 기기에 저장됩니다'}</span></h2>
        {apiReady && roundTabs}
        {apiReady && (
          shownResults.length === 0 ? <p className="cb-note">서버에 아직 채점 결과가 없습니다.</p> : (
            <div className="cb-table-wrap">
              <table className="cb-table">
                <thead><tr><th>회차</th><th>평가일</th><th>반</th><th>학생</th><th>성공</th><th>실패</th><th>연속</th></tr></thead>
                <tbody>
                  {shownResults.map((r) => (
                    <tr key={r.id}>
                      <td>{r.round || '-'}</td><td>{r.date}</td><td>{r.className}</td><td>{r.student1} · {r.student2}</td>
                      <td className="ok">{r.success}</td><td className="bad">{r.fail}</td><td>{r.bestStreak}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
        {apiReady && records.length > 0 && <p className="cb-note" style={{ marginTop: 12 }}>아래는 이 기기에 저장된 기록입니다.</p>}
        {records.length === 0 ? (
          !apiReady && <p className="cb-note">아직 저장된 기록이 없습니다.</p>
        ) : (
          <>
            <div className="cb-table-wrap">
              <table className="cb-table">
                <thead><tr><th>평가일</th><th>반</th><th>학생</th><th>성공</th><th>실패</th><th>연속</th><th></th></tr></thead>
                <tbody>
                  {records.map((r) => (
                    <tr key={r.id}>
                      <td>{r.date}</td><td>{r.className}</td><td>{r.student1} · {r.student2}</td>
                      <td className="ok">{r.success}</td><td className="bad">{r.fail}</td><td>{r.bestStreak}</td>
                      <td><button type="button" className="cb-x" onClick={() => onDeleteRecord(r.id)}>✕</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <button type="button" className="cb-btn ghost" onClick={() => exportRecordsToExcel(records)}>📥 엑셀로 내려받기</button>
          </>
        )}
      </section>

      <section className="cb-card cb-auto cb-tips">
        <h2>잘 찍는 요령</h2>
        <ul>
          <li>두 아이가 <b>옆모습</b>으로 한 화면에 들어오게, 공이 화면에서 <b>좌우로</b> 오가도록 찍어 주세요.</li>
          <li>휴대폰을 <b>고정</b>(삼각대나 책상 위)하고, 한 영상에는 <b>한 팀(2명)</b>만 나오게 해 주세요.</li>
          <li>노란 공이 잘 보이도록 노란 옷·노란 배경은 피하고, 역광은 피해 주세요.</li>
          <li>자동 판정은 참고용입니다. 결과 목록에서 성공/실패를 눌러 바꾸거나 지우고, 빠진 건 추가해 주세요.</li>
        </ul>
      </section>

      {toast && <div className="cb-toast">{toast}</div>}
    </div>
  );
}
