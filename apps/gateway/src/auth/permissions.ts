import type { PermissionCode } from '../types.js';

export interface PermissionDef {
  code: PermissionCode;
  name: string;
  description: string;
  group: string;
}

export const PERMISSIONS: PermissionDef[] = [
  { code: 'dashboard:view', name: '대시보드 조회', description: '대시보드 요약 조회', group: '대시보드' },
  { code: 'routes:view', name: '라우트 조회', description: '라우트 목록·상세 조회', group: '라우트' },
  { code: 'routes:manage', name: '라우트 관리', description: '라우트 생성·수정·삭제·헬스체크', group: '라우트' },
  { code: 'clients:view', name: '클라이언트 조회', description: '클라이언트 목록·상세 조회', group: '클라이언트' },
  { code: 'clients:manage', name: '클라이언트 관리', description: '클라이언트·API 키·암호화 키 관리', group: '클라이언트' },
  { code: 'logs:view', name: '로그 조회', description: '요청 로그·감사 로그 조회', group: '로그' },
  { code: 'monitoring:view', name: '모니터링 조회', description: '시계열·집계 모니터링 조회', group: '모니터링' },
  { code: 'users:view', name: '사용자 조회', description: '관리자 사용자 조회', group: '사용자' },
  { code: 'users:manage', name: '사용자 관리', description: '사용자 생성·수정·삭제·비밀번호 초기화', group: '사용자' },
  { code: 'roles:view', name: '역할 조회', description: '역할·권한 조회', group: '역할' },
  { code: 'roles:manage', name: '역할 관리', description: '역할 생성·수정·삭제', group: '역할' },
  { code: 'settings:view', name: '설정 조회', description: '게이트웨이 설정 조회', group: '설정' },
  { code: 'settings:manage', name: '설정 관리', description: '게이트웨이 설정 수정(즉시 반영)', group: '설정' },
  { code: 'ai:view', name: 'AI 조회', description: 'AI 상태·제안 조회', group: 'AI' },
  { code: 'ai:manage', name: 'AI 관리', description: 'AI 분석 실행·제안 승인/거부', group: 'AI' },
  { code: 'playground:use', name: '플레이그라운드', description: '게이트웨이 호출 테스트', group: '플레이그라운드' },
];

export const ALL_PERMISSIONS = PERMISSIONS.map((p) => p.code);

const VIEW_ONLY: PermissionCode[] = ALL_PERMISSIONS.filter(
  (code) => code.endsWith(':view') || code === 'playground:use',
);

export const SYSTEM_ROLES: { name: string; description: string; permissions: PermissionCode[] }[] = [
  { name: 'SUPER_ADMIN', description: '전체 권한', permissions: [...ALL_PERMISSIONS] },
  {
    name: 'OPERATOR',
    description: '실무 운영 권한(사용자·역할·설정 관리는 조회만)',
    permissions: ALL_PERMISSIONS.filter(
      (code) => !['users:manage', 'roles:manage', 'settings:manage'].includes(code),
    ),
  },
  { name: 'VIEWER', description: '조회 전용 + 플레이그라운드', permissions: [...VIEW_ONLY] },
];

export function isPermissionCode(value: string): value is PermissionCode {
  return (ALL_PERMISSIONS as string[]).includes(value);
}
