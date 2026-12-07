import { useRef, useState } from 'react';

// 확인 필요 표시 + 메모 쓰기 (제출 목록과 채점 화면에서 같이 씀)
// 폰에서도 쓰기 쉽게: 여러 줄 입력칸 + "메모 저장" 버튼. 칸을 벗어날 때도 자동 저장.
export default function ReviewMemo({ flag, note, onSave, onClose, autoFocus = false }) {
  const [text, setText] = useState(note || '');
  const [on, setOn] = useState(!!flag);
  const [state, setState] = useState(''); // '' | saving | saved | 오류 문구
  const last = useRef({ flag: !!flag, note: (note || '').trim() });

  const save = async (nextFlag, nextText) => {
    const n = (nextText || '').trim();
    if (last.current.flag === nextFlag && last.current.note === n) { setState('saved'); return true; }
    setState('saving');
    try {
      await onSave(nextFlag, n);
      last.current = { flag: nextFlag, note: n };
      setOn(nextFlag);
      setState('saved');
      return true;
    } catch (e) {
      setState(e?.message || '저장 실패');
      return false;
    }
  };
  // 메모를 쓰면 확인 필요 표시도 같이 켬
  const saveNote = () => save(on || !!text.trim(), text);
  const toggle = () => save(!on, text);

  return (
    <div className={`cb-review-box ${on ? 'on' : ''}`}>
      <textarea
        className="cb-review-input"
        rows={2}
        maxLength={300}
        autoFocus={autoFocus}
        placeholder="메모 (예: 공이 화면 밖으로 나감, 다시 볼 것)"
        value={text}
        onChange={(e) => { setText(e.target.value); setState(''); }}
        onBlur={() => { if (text.trim() !== last.current.note) saveNote(); }}
      />
      <div className="cb-review-actions">
        <button type="button" className="cb-btn" onMouseDown={(e) => e.preventDefault()} onClick={saveNote} disabled={state === 'saving'}>💾 메모 저장</button>
        <button type="button" className={`cb-btn ${on ? 'bad-solid' : 'ghost'}`} onMouseDown={(e) => e.preventDefault()} onClick={toggle} disabled={state === 'saving'} aria-pressed={on}>{on ? '🚩 표시 끄기' : '🚩 확인 필요'}</button>
        {onClose && <button type="button" className="cb-btn ghost" onClick={onClose}>닫기</button>}
        {state && <span className="cb-sub">{state === 'saving' ? '저장 중...' : state === 'saved' ? '✅ 저장됨' : state}</span>}
      </div>
    </div>
  );
}
