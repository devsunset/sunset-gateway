"use client";

import { useState } from "react";
import {
  ArrowDownToLine, ArrowUpFromLine, Copy, ExternalLink, Fingerprint, Inbox,
  Lock, MonitorSmartphone, Route, Server, Timer, Trash2, Workflow,
} from "lucide-react";
import { formatBytes, type Exchange } from "@/lib/instrument";

function statusClass(status: number | null, error: string | null): string {
  if (error || status === null) return "bad-text";
  if (status < 300) return "ok-text";
  if (status < 500) return "warn-text";
  return "bad-text";
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname + parsed.search;
  } catch {
    return url;
  }
}

export function Inspector({
  exchanges, selectedId, onSelect, onClear, consoleUrl,
}: {
  exchanges: Exchange[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  onClear: () => void;
  consoleUrl: string;
}) {
  const [tab, setTab] = useState<"timeline" | "raw" | "hops">("timeline");
  const [copied, setCopied] = useState(false);
  const selected = exchanges.find((exchange) => exchange.id === selectedId) ?? exchanges[0] ?? null;

  const copyRequestId = async () => {
    if (!selected?.requestId) return;
    await navigator.clipboard.writeText(selected.requestId).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="card">
      <div className="card-head">
        <Workflow size={17} />
        <h3>요청 인스펙터</h3>
        <span className="badge">{exchanges.length}건</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClear} disabled={exchanges.length === 0}>
          <Trash2 size={14} /> 비우기
        </button>
      </div>
      <div className="inspector-tabs">
        <button type="button" className={tab === "timeline" ? "active" : ""} onClick={() => setTab("timeline")}>
          <Timer size={15} /> 타임라인
        </button>
        <button type="button" className={tab === "raw" ? "active" : ""} onClick={() => setTab("raw")}>
          <ArrowUpFromLine size={15} /> 요청·응답 원문
        </button>
        <button type="button" className={tab === "hops" ? "active" : ""} onClick={() => setTab("hops")}>
          <Route size={15} /> 홉 추적
        </button>
      </div>

      {tab === "timeline" && (
        exchanges.length === 0 ? (
          <div className="empty-state">
            <Inbox size={30} />
            <div className="es-title">아직 호출이 없습니다</div>
            왼쪽 시나리오를 실행하면 실제 요청이 여기에 시간순으로 쌓입니다.
          </div>
        ) : (
          <div className="timeline">
            {exchanges.map((exchange) => (
              <button
                key={exchange.id}
                type="button"
                className={`tl-row${selected?.id === exchange.id ? " selected" : ""}`}
                onClick={() => { onSelect(exchange.id); setTab("raw"); }}
              >
                <span className={`method ${exchange.method}`}>{exchange.method}</span>
                <span className="tl-main">
                  <span className="tl-label">{exchange.label}{exchange.requestEncrypted ? " · v2 암호화" : ""}</span>
                  <span className="tl-path" style={{ display: "block" }}>{pathOf(exchange.url)}</span>
                </span>
                <span className="tl-meta">
                  <span className={`tl-status ${statusClass(exchange.status, exchange.error)}`}>
                    {exchange.error ? "오류" : exchange.status}
                  </span>
                  <span className="tl-ms" style={{ display: "block" }}>
                    {exchange.durationMs.toFixed(0)}ms · {formatBytes(exchange.requestBytes + exchange.responseBytes)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )
      )}

      {tab !== "timeline" && !selected && (
        <div className="empty-state">
          <Inbox size={30} />
          <div className="es-title">선택된 요청이 없습니다</div>
          시나리오를 먼저 실행해 주십시오.
        </div>
      )}

      {tab === "raw" && selected && (
        <div className="inspector-body">
          <div>
            <h4><Fingerprint size={14} /> 추적 정보</h4>
            <dl className="kv">
              <dt>요청 추적 ID</dt>
              <dd>
                {selected.requestId ? (
                  <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="mono">{selected.requestId}</span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={copyRequestId}>
                      <Copy size={13} /> {copied ? "복사됨" : "복사"}
                    </button>
                    <a
                      className="btn btn-ghost btn-sm"
                      href={`${consoleUrl.replace(/\/$/, "")}/logs?q=${encodeURIComponent(selected.requestId)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink size={13} /> 콘솔 로그에서 보기
                    </a>
                  </span>
                ) : "없음 (게이트웨이 응답 헤더에 없음)"}
              </dd>
              <dt>traceparent</dt><dd className="mono">{selected.traceparent ?? "없음"}</dd>
              <dt>상태 / 소요</dt>
              <dd>
                <span className={statusClass(selected.status, selected.error)} style={{ fontWeight: 700 }}>
                  {selected.error ?? `HTTP ${selected.status}`}
                </span>
                {" · "}전체 {selected.durationMs.toFixed(1)}ms
                {selected.gatewayDurationMs !== null && ` · 게이트웨이 구간 ${selected.gatewayDurationMs}ms (x-sunset-duration-ms)`}
              </dd>
              <dt>전송 바이트</dt>
              <dd>요청 {formatBytes(selected.requestBytes)} · 응답 {formatBytes(selected.responseBytes)}</dd>
            </dl>
          </div>

          <div>
            <h4><ArrowUpFromLine size={14} /> 요청 원문</h4>
            <pre className="code">{`${selected.method} ${pathOf(selected.url)}\n${Object.entries(selected.requestHeaders).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${selected.requestPreview}`}</pre>
            {selected.requestEncrypted && selected.plaintext && (
              <>
                <h4 style={{ marginTop: 12 }}><Lock size={14} /> 암호화 전 평문 (비교)</h4>
                <pre className="code">{selected.plaintext}</pre>
              </>
            )}
          </div>

          <div>
            <h4><ArrowDownToLine size={14} /> 응답 원문{selected.responseEncrypted ? " (v2 암호문 — SDK가 복호화해 화면에 표시)" : ""}</h4>
            <pre className="code">{`${selected.status ? `HTTP ${selected.status}` : "응답 없음"}\n${Object.entries(selected.responseHeaders).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${selected.responsePreview}`}</pre>
          </div>
        </div>
      )}

      {tab === "hops" && selected && (
        <div className="inspector-body">
          <div className="hop-flow">
            <div className="hop">
              <div className="hop-rail"><span className="hop-node"><MonitorSmartphone size={15} /></span><span className="hop-line" /></div>
              <div className="hop-body">
                <div className="hop-name">클라이언트 (이 브라우저 · TypeScript SDK)</div>
                <div className="hop-desc">
                  {selected.method} {pathOf(selected.url)} · 요청 {formatBytes(selected.requestBytes)}
                  {selected.requestEncrypted ? " · 본문 v2 암호화(AES-256-GCM)" : " · 평문 전송"}
                </div>
              </div>
            </div>
            <div className="hop">
              <div className="hop-rail"><span className="hop-node"><Route size={15} /></span><span className="hop-line" /></div>
              <div className="hop-body">
                <div className="hop-name">
                  SUNSET GATEWAY
                  {selected.gatewayDurationMs !== null && <span className="badge accent">게이트웨이 구간 {selected.gatewayDurationMs}ms</span>}
                </div>
                <div className="hop-desc">
                  API 키·세션 인증, 속도 제한, 복호화/재암호화, 라우팅을 거쳐 업스트림으로 중계합니다.
                  {selected.requestId && <> 추적 ID <span className="mono">{selected.requestId}</span></>}
                </div>
              </div>
            </div>
            <div className="hop">
              <div className="hop-rail"><span className="hop-node"><Server size={15} /></span><span className="hop-line" /></div>
              <div className="hop-body">
                <div className="hop-name">샘플 서비스 (업스트림)</div>
                <div className="hop-desc">
                  응답 {selected.error ? "없음 (연결 실패)" : `HTTP ${selected.status}`} · {formatBytes(selected.responseBytes)}
                  {selected.responseEncrypted ? " · v2 암호화 응답" : ""}
                  {" · "}왕복 전체 {selected.durationMs.toFixed(1)}ms
                </div>
              </div>
            </div>
          </div>
          <div className="alert info">
            <Timer size={16} />
            <span>
              전체 소요는 브라우저에서 측정한 실제 왕복 시간이고, 게이트웨이 구간은 게이트웨이가
              응답 헤더(<span className="mono">x-sunset-duration-ms</span>)로 알려준 실제 값입니다.
              클라이언트→게이트웨이 HTTP 구간은 CORS 회피를 위해 이 앱의 같은 오리진 프록시(rewrite)를 거칩니다.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
