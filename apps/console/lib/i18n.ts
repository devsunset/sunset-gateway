import type { Lang } from "./types";
const dict: Record<string, { ko: string; en: string }> = {
  dashboard: { ko: "대시보드", en: "Dashboard" }, routes: { ko: "라우트", en: "Routes" }, clients: { ko: "클라이언트", en: "Clients" },
  logs: { ko: "요청 로그", en: "Request Logs" }, monitoring: { ko: "모니터링", en: "Monitoring" }, users: { ko: "사용자", en: "Users" },
  roles: { ko: "역할·권한", en: "Roles & Permissions" }, settings: { ko: "설정", en: "Settings" }, ai: { ko: "AI 인사이트", en: "AI Insights" },
  playground: { ko: "플레이그라운드", en: "Playground" }, login: { ko: "로그인", en: "Sign in" }, logout: { ko: "로그아웃", en: "Sign out" },
  search: { ko: "검색", en: "Search" }, create: { ko: "등록", en: "Create" }, edit: { ko: "수정", en: "Edit" }, delete: { ko: "삭제", en: "Delete" },
  save: { ko: "저장", en: "Save" }, cancel: { ko: "취소", en: "Cancel" }, close: { ko: "닫기", en: "Close" }, refresh: { ko: "새로고침", en: "Refresh" },
  name: { ko: "이름", en: "Name" }, description: { ko: "설명", en: "Description" }, enabled: { ko: "활성", en: "Enabled" }, disabled: { ko: "비활성", en: "Disabled" },
  status: { ko: "상태", en: "Status" }, actions: { ko: "작업", en: "Actions" }, createdAt: { ko: "등록일", en: "Created" },
  loading: { ko: "불러오는 중…", en: "Loading…" }, empty: { ko: "표시할 데이터가 없습니다.", en: "No data to show." },
  denied: { ko: "접근 권한이 없습니다", en: "Access denied" }, deniedDesc: { ko: "이 화면을 볼 권한이 없습니다. 관리자에게 권한 부여를 요청해 주세요.", en: "You do not have permission to view this page. Ask an administrator to grant access." },
  skin: { ko: "스킨", en: "Skin" }, language: { ko: "언어", en: "Language" }, dark: { ko: "다크", en: "Dark" }, light: { ko: "라이트", en: "Light" }, sunset: { ko: "선셋", en: "Sunset" },
  confirmDelete: { ko: "정말 삭제하시겠습니까? 이 작업은 되돌릴 수 없습니다.", en: "Delete this item? This cannot be undone." },
  saved: { ko: "저장했습니다.", en: "Saved." }, deleted: { ko: "삭제했습니다.", en: "Deleted." },
  total: { ko: "전체", en: "Total" }, detail: { ko: "상세", en: "Detail" }, all: { ko: "전체", en: "All" },
};
export function t(lang: Lang, key: string): string { return dict[key]?.[lang] ?? key; }
