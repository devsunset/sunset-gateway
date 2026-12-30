"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, CircleCheck, CircleX, Eye, EyeOff, LoaderCircle } from "lucide-react";

/** 네이티브 select를 쓰지 않는 커스텀 셀렉트 (콘솔과 동일 패턴) */
export function Select({
  value, options, onChange, ariaLabel,
}: {
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  const current = options.find((option) => option.value === value);
  return (
    <div className="select" ref={ref}>
      <button type="button" className="select-btn" aria-label={ariaLabel} onClick={() => setOpen((v) => !v)}>
        <span>{current?.label ?? value}</span>
        <ChevronDown size={16} />
      </button>
      {open && (
        <div className="select-menu">
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`select-opt${option.value === value ? " sel" : ""}`}
              onClick={() => { onChange(option.value); setOpen(false); }}
            >
              <span>{option.label}</span>
              {option.value === value && <Check size={15} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 마스킹 표시 + 눈 버튼으로만 잠깐 확인하는 비밀값 입력 */
export function SecretInput({
  value, onChange, placeholder, ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="secret-wrap">
      <input
        className="input mono"
        type={show ? "text" : "password"}
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="secret-eye"
        aria-label={show ? "값 숨기기" : "값 보기"}
        onClick={() => setShow((v) => !v)}
      >
        {show ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}

export function StatusIcon({ state }: { state: "idle" | "running" | "pass" | "fail" }) {
  if (state === "running") return <LoaderCircle size={17} className="spin" style={{ color: "var(--accent)" }} />;
  if (state === "pass") return <CircleCheck size={17} style={{ color: "var(--green)" }} />;
  if (state === "fail") return <CircleX size={17} style={{ color: "var(--red)" }} />;
  return <span style={{ width: 17, height: 17, borderRadius: "50%", border: "2px solid var(--border)", display: "inline-block" }} />;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label>{label}{hint && <span className="hint">{hint}</span>}</label>
      {children}
    </div>
  );
}
