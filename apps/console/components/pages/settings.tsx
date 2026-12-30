"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, Bot, Check, Download, FileUp, Moon, Palette, RefreshCw, Save, Settings as SettingsIcon, Sun, Sunset, X } from "lucide-react";
import { downloadFile, get, post, put } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { L, t, tf } from "@/lib/i18n";
import { pick } from "@/lib/format";
import { ConfirmModal, ErrorState, LoadingState, Toggle, useToast } from "@/components/ui";
import type { AdminImportResult, Lang, Skin } from "@/lib/types";

interface SettingDef { key: string; label: string; labelEn: string; desc: string; descEn: string; type: "number" | "text" | "boolean"; unit?: string; unitEn?: string; }
const DEFS: SettingDef[] = [
  { key: "gateway.defaultRateLimitPerMinute", label: "기본 속도 제한", labelEn: "Default rate limit", desc: "라우트·클라이언트에 값이 없을 때 적용되는 분당 허용 횟수", descEn: "Per-minute allowance when a route/client has no value", type: "number", unit: "회/분", unitEn: "/min" },
  { key: "gateway.circuitBreakerThreshold", label: "서킷브레이커 임계값", labelEn: "Circuit-breaker threshold", desc: "연속 실패가 이 횟수에 닿으면 서킷이 열려 업스트림 호출을 차단합니다", descEn: "Consecutive failures that open the circuit and block upstream calls", type: "number", unit: "회", unitEn: "failures" },
  { key: "gateway.circuitBreakerResetMs", label: "서킷브레이커 복구 대기", labelEn: "Circuit-breaker reset wait", desc: "서킷이 열린 뒤 반쯤 열어 시험 호출을 허용하기까지의 시간", descEn: "Time before the open circuit half-opens for a trial call", type: "number", unit: "ms", unitEn: "ms" },
  { key: "log.retentionDays", label: "요청 로그 보관 기간", labelEn: "Request-log retention", desc: "이 기간이 지난 요청 로그는 정리 대상이 됩니다", descEn: "Request logs older than this are eligible for cleanup", type: "number", unit: "일", unitEn: "days" },
  { key: "upload.maxBytes", label: "업로드 최대 크기", labelEn: "Max upload size", desc: "멀티파트 업로드 본문의 최대 바이트 수", descEn: "Maximum multipart upload body size in bytes", type: "number", unit: "bytes", unitEn: "bytes" },
  { key: "upload.allowedExtensions", label: "업로드 허용 확장자", labelEn: "Allowed upload extensions", desc: "쉼표로 구분합니다. 예: png,jpg,pdf,zip", descEn: "Comma-separated. E.g. png,jpg,pdf,zip", type: "text" },
  { key: "session.ttlMinutes", label: "세션 토큰 유효 시간", labelEn: "Session token lifetime", desc: "발급된 세션 토큰이 만료되기까지의 시간(호출 시 연장)", descEn: "Minutes until an issued session token expires (extended on use)", type: "number", unit: "분", unitEn: "min" },
  { key: "ai.enabled", label: "AI 인사이트 사용", labelEn: "Use AI Insights", desc: "끄면 AI 분석과 제안 생성이 중단됩니다", descEn: "When off, AI analysis and suggestions stop", type: "boolean" },
];

export default function SettingsPage() {
  const auth = useAuth(); const toast = useToast(); const manage = auth.can("settings:manage");
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [aiStatus, setAiStatus] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importFile, setImportFile] = useState<{ name: string; size: number; data: unknown; summary: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [confirmImport, setConfirmImport] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Record<string, unknown>>("/api/settings");
      const raw = (res.values && typeof res.values === "object" ? res.values : res) as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      for (const d of DEFS) next[d.key] = raw[d.key] ?? (d.type === "boolean" ? false : d.type === "number" ? 0 : "");
      setValues(next);
      get<Record<string, unknown>>("/api/ai/status").then(setAiStatus).catch(() => setAiStatus(null));
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {};
      for (const d of DEFS) payload[d.key] = d.type === "number" ? Number(values[d.key]) : values[d.key];
      await put("/api/settings", { values: payload });
      // 실제 반영 확인: 다시 읽어 비교
      const res = await get<Record<string, unknown>>("/api/settings");
      const raw = (res.values && typeof res.values === "object" ? res.values : res) as Record<string, unknown>;
      const mismatched = DEFS.filter((d) => String(raw[d.key] ?? "") !== String(payload[d.key] ?? ""));
      if (mismatched.length === 0) toast(L(auth.lang, "설정을 저장했고, 다시 읽어 실제 반영을 확인했습니다.", "Settings saved and verified by reading them back."));
      else toast(`저장했으나 일부 값이 다르게 읽힙니다: ${mismatched.map((d) => d.key).join(", ")}`, "error");
      const next: Record<string, unknown> = {};
      for (const d of DEFS) next[d.key] = raw[d.key] ?? values[d.key];
      setValues(next);
    } catch (e) { toast(e instanceof Error ? e.message : "저장에 실패했습니다.", "error"); }
    finally { setBusy(false); }
  };

  const exportBackup = async () => {
    setExporting(true);
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const name = await downloadFile("/api/admin/export", `sunset-gateway-backup-${stamp}.json`);
      toast(tf(auth.lang, "exported", { name }));
    } catch (e) { toast(e instanceof Error ? e.message : "백업 내보내기에 실패했습니다.", "error"); }
    finally { setExporting(false); }
  };

  const pickImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const data = JSON.parse(text) as unknown;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("백업 파일은 JSON 객체 형식이어야 합니다.");
      const obj = data as Record<string, unknown>;
      const parts = Object.entries(obj)
        .map(([k, v]) => Array.isArray(v) ? `${k} ${v.length}건` : v && typeof v === "object" ? `${k} ${Object.keys(v as object).length}개 항목` : null)
        .filter(Boolean);
      setImportFile({ name: file.name, size: file.size, data, summary: parts.length ? parts.join(" · ") : "항목 정보를 읽을 수 없습니다." });
    } catch (e) {
      toast(e instanceof Error ? `백업 파일을 읽을 수 없습니다: ${e.message}` : "백업 파일을 읽을 수 없습니다.", "error");
    }
  };

  const runImport = async () => {
    if (!importFile) return;
    setImporting(true);
    try {
      const res = await post<AdminImportResult>("/api/admin/import", importFile.data);
      const counts = res.imported || res.counts;
      const detail = counts ? Object.entries(counts).map(([k, v]) => `${k} ${v}건`).join(" · ") : (res.message || "");
      toast(detail ? `${t(auth.lang, "backupImported")} ${detail}` : t(auth.lang, "backupImported"));
      setImportFile(null); setConfirmImport(false);
      await load();
    } catch (e) { toast(e instanceof Error ? e.message : "백업 가져오기에 실패했습니다.", "error"); }
    finally { setImporting(false); }
  };

  const skins: { v: Skin; icon: React.ReactNode; label: string }[] = [
    { v: "dark", icon: <Moon size={15} />, label: t(auth.lang, "dark") },
    { v: "light", icon: <Sun size={15} />, label: t(auth.lang, "light") },
    { v: "sunset", icon: <Sunset size={15} />, label: t(auth.lang, "sunset") },
  ];
  const aiConnected = aiStatus ? Boolean(pick(aiStatus, ["connected", "externalConnected", "configured"])) : false;
  const aiModeRaw = aiStatus ? String(pick(aiStatus, ["mode", "provider", "source"], aiConnected ? "외부 AI 연결됨" : "규칙 기반")) : "-";
  const aiMode = auth.lang === "en" ? ({ "규칙 기반": "Rule-based", "외부 AI 연결됨": "External AI" } as Record<string, string>)[aiModeRaw] || aiModeRaw : aiModeRaw;

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(auth.lang, "설정", "Settings")}</h1><div className="desc">{L(auth.lang, "게이트웨이 동작 설정과 개인 화면 설정을 관리합니다. 저장하면 즉시 반영됩니다.", "Gateway behavior and personal display settings. Saving applies immediately.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(auth.lang, "새로고침", "Refresh")}</button>
        {manage && <button type="button" className="btn btn-primary" disabled={busy || loading} onClick={save}><Save size={15} />{busy ? L(auth.lang, "저장 중…", "Saving…") : L(auth.lang, "설정 저장", "Save settings")}</button>}
      </div>

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <h3 style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}><Palette size={16} color="var(--accent)" />{L(auth.lang, "개인 설정", "Personal settings")}</h3>
        <div className="grid-2">
          <div className="field"><label>{t(auth.lang, "skin")} <span className="hint">{L(auth.lang, "즉시 화면에 반영, 이 브라우저에 저장", "applies instantly, saved in this browser")}</span></label>
            <div className="chips">{skins.map((s) => (
              <button key={s.v} type="button" className={`chip ${auth.skin === s.v ? "active" : ""}`} onClick={() => { auth.setSkin(s.v); toast(L(auth.lang, `스킨을 ${s.label}(으)로 바꿨습니다.`, `Skin changed to ${s.label}.`)); }}>{s.icon}{s.label}</button>
            ))}</div></div>
          <div className="field"><label>{t(auth.lang, "language")} <span className="hint">{L(auth.lang, "화면 언어 전환", "interface language")}</span></label>
            <div className="chips">{(["ko", "en"] as Lang[]).map((l) => (
              <button key={l} type="button" className={`chip ${auth.lang === l ? "active" : ""}`} onClick={() => auth.setLang(l)}><Check size={14} style={{ visibility: auth.lang === l ? "visible" : "hidden" }} />{l === "ko" ? "한국어 (KO)" : "English (EN)"}</button>
            ))}</div></div>
        </div>
      </div>

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <h3 style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}><Bot size={16} color="var(--accent)" />{L(auth.lang, "AI 연결 상태", "AI connection")}</h3>
        {aiStatus === null ? <div className="muted">{L(auth.lang, "AI 상태(/api/ai/status)를 불러오지 못했습니다.", "Could not load AI status (/api/ai/status).")}</div> : (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span className={`badge ${aiConnected ? "green" : "yellow"}`}>{aiConnected ? L(auth.lang, "외부 AI 연결됨", "External AI connected") : L(auth.lang, "외부 AI 미연결 — 규칙 기반 분석만 동작", "No external AI — rule-based analysis only")}</span>
            <span className="badge">{L(auth.lang, "모드", "Mode")}: {aiMode}</span>
            {pick(aiStatus, ["model"]) !== undefined && <span className="badge mono">{L(auth.lang, "모델", "Model")}: {String(pick(aiStatus, ["model"]))}</span>}
            <span className={`badge ${values["ai.enabled"] ? "green" : "red"}`}>{L(auth.lang, "AI 인사이트", "AI Insights")} {values["ai.enabled"] ? L(auth.lang, "사용", "on") : L(auth.lang, "중지", "off")}</span>
          </div>
        )}
      </div>

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <h3 style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}><Archive size={16} color="var(--accent)" />{t(auth.lang, "backup")}</h3>
        <p className="muted small" style={{ margin: "0 0 14px" }}>{t(auth.lang, "backupDesc")}</p>
        {!manage && <div className="alert warn">{L(auth.lang, "백업 가져오기는 settings:manage 권한이 필요합니다. 내보내기는 조회 권한으로 가능합니다.", "Importing a backup needs settings:manage. Export works with view permission.")}</div>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={exporting} onClick={exportBackup}>
            <Download size={15} />{exporting ? t(auth.lang, "exporting") : t(auth.lang, "backupExport")}
          </button>
          <button type="button" className="btn" disabled={!manage || importing} onClick={() => importRef.current?.click()}>
            <FileUp size={15} />{t(auth.lang, "backupImport")}
          </button>
          <input ref={importRef} type="file" accept="application/json,.json" style={{ display: "none" }}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void pickImportFile(f); e.target.value = ""; }} />
        </div>
        {importFile && (
          <div className="file-drop" style={{ marginTop: 14, textAlign: "left" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Archive size={15} color="var(--accent)" />
              <strong className="mono">{importFile.name}</strong>
              <span className="badge">{(importFile.size / 1024).toFixed(1)} KB</span>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn btn-sm" onClick={() => setImportFile(null)}><X size={14} />{t(auth.lang, "cancel")}</button>
              <button type="button" className="btn btn-sm btn-primary" disabled={importing} onClick={() => setConfirmImport(true)}>
                <FileUp size={14} />{t(auth.lang, "backupImport")}
              </button>
            </div>
            <div className="small muted" style={{ marginTop: 8 }}>{importFile.summary}</div>
            <div className="small" style={{ marginTop: 6, color: "var(--yellow)" }}>{t(auth.lang, "backupImportWarn")}</div>
          </div>
        )}
      </div>

      <div className="card card-pad">
        <h3 style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}><SettingsIcon size={16} color="var(--accent)" />{L(auth.lang, "게이트웨이 설정", "Gateway settings")}</h3>
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : (
          <>
            {!manage && <div className="alert warn">{L(auth.lang, "조회 권한만 있어 설정을 바꿀 수 없습니다(settings:manage 필요).", "View-only permission: settings cannot be changed (settings:manage required).")}</div>}
            <div className="form-grid">
              {DEFS.filter((d) => d.type !== "boolean").map((d) => (
                <div key={d.key} className="field">
                  <label>{L(auth.lang, d.label, d.labelEn)} {d.unit && <span className="hint">({L(auth.lang, d.unit, d.unitEn || d.unit)})</span>}</label>
                  <input className="input" type={d.type === "number" ? "number" : "text"} disabled={!manage}
                    value={String(values[d.key] ?? "")}
                    onChange={(e) => setValues({ ...values, [d.key]: d.type === "number" ? Number(e.target.value) : e.target.value })} />
                  <span className="hint mono">{d.key}</span>
                  <span className="hint">{L(auth.lang, d.desc, d.descEn)}</span>
                </div>
              ))}
            </div>
            {DEFS.filter((d) => d.type === "boolean").map((d) => (
              <Toggle key={d.key} label={`${L(auth.lang, d.label, d.labelEn)} (${d.key})`} desc={L(auth.lang, d.desc, d.descEn)} checked={Boolean(values[d.key])}
                disabled={!manage} onChange={(v) => { if (manage) setValues({ ...values, [d.key]: v }); }} />
            ))}
            {manage && <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={save}><Save size={15} />{busy ? L(auth.lang, "저장 중…", "Saving…") : L(auth.lang, "설정 저장", "Save settings")}</button>
            </div>}
          </>
        )}
      </div>

      {confirmImport && importFile && (
        <ConfirmModal title={t(auth.lang, "backupImportTitle")} danger busy={importing}
          confirmLabel={t(auth.lang, "backupImport")}
          message={`${importFile.name} (${importFile.summary}) — ${t(auth.lang, "backupImportWarn")}`}
          onClose={() => setConfirmImport(false)}
          onConfirm={runImport} />
      )}
    </div>
  );
}
